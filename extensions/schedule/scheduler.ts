/**
 * 定时任务调度内核状态机
 *
 * 职责边界：
 * - 单 tick 驱动（wall-clock 对比 nextRunAt，避免 Node 24.8 天 setTimeout 上限与休眠漂移）
 * - 门控：仅在会话空闲、无排队消息、无阻塞 UI 弹窗、且（按配置）输入框无草稿时唤醒 Agent
 * - 安全护栏：积压合并（同任务错过多次仅补发一次）、任务数上限、TTL/maxRuns 自动终止、
 *   Esc 中断/连续失败自动暂停熔断、防递归新建循环任务
 * - 同一会话的各个分支共用一份任务，先将增量写入会话再唤醒
 */
import { randomBytes } from 'node:crypto'
import { computeNextRunAt, describeSchedule, formatDateTime, parseDurationMs, parseScheduleSpec } from './parser'
import { cloneJob } from './store'
import type { JobChanges, RunOutcome, ScheduleConfig, ScheduledJob, ScheduleKind, ScheduleSpec, ScheduleTriggerDetails } from './types'

const MAX_HISTORY = 10

export class ScheduleEngine {
  private readonly config: ScheduleConfig
  private readonly host: SchedulerHost

  private readonly jobs = new Map<string, ScheduledJob>()
  private automatic = true
  private manualQueue: string[] = []
  private timer: ReturnType<typeof setInterval> | undefined
  private inactiveReason: string | undefined = 'Schedule is disabled until the session starts.'

  /** Pi 会延后执行 agent_settled 中请求的轮次，等待启动和正在执行都占用调度名额 */
  private activeTrigger?: {
    id: string
    startedAt: number
    runNumber: number
    phase: 'waiting-custom' | 'waiting-user' | 'running'
  }

  constructor(config: ScheduleConfig, host: SchedulerHost) {
    this.config = config
    this.host = host
  }

  /** 命令与工具在进入面板、转交自然语言或修改任务前统一检查 */
  get disabledReason(): string | undefined {
    return this.inactiveReason
  }

  /** 是否正处于定时任务触发的 Agent 轮次内 */
  isInTriggeredTurn(): boolean {
    return this.activeTrigger?.phase === 'running'
  }

  /** 仅在当前实例取得会话调度权后启动 */
  start(sessionJobs: ScheduledJob[], options: { enableTimer?: boolean; automatic?: boolean } = {}): void {
    this.stopTimer()
    this.inactiveReason = undefined
    this.jobs.clear()
    this.automatic = options.automatic ?? true
    this.manualQueue = []
    this.activeTrigger = undefined

    for (const job of sessionJobs) {
      this.jobs.set(job.id, cloneJob(job))
    }

    this.reconcileJobs()
    if (this.disabledReason) return

    if (this.automatic && options.enableTimer !== false) {
      this.timer = setInterval(() => {
        this.tick()
      }, this.config.tickMs)
      this.timer.unref?.()
    }

    this.host.onStateChange()
  }

  /** 停止定时器并清理内存状态（幂等，用于 session_shutdown） */
  dispose(reason = 'Schedule is disabled because the session has closed.'): void {
    this.inactiveReason = reason
    this.stopTimer()
    this.jobs.clear()
    this.manualQueue = []
    this.activeTrigger = undefined
  }

  /** 创建新定时任务 */
  createJob(input: CreateJobInput): EngineResult<ScheduledJob> {
    if (this.disabledReason) return { ok: false, error: this.disabledReason }
    const now = this.host.now()

    const prompt = (input.prompt ?? '').trim()
    const taskFile = input.taskFile?.trim() || undefined
    if (!prompt && !taskFile) {
      return { ok: false, error: 'Provide either a prompt or a taskFile.' }
    }

    const parsed = input.spec
      ? { ok: true as const, spec: input.spec }
      : parseScheduleSpec(input.schedule ?? '', {
        now,
        minIntervalMs: this.config.minIntervalMs,
        defaultTimezone: this.config.timezone,
        timezone: input.timezone,
        explicitKind: input.kind,
      })

    if (!parsed.ok) return parsed
    const spec = parsed.spec

    const guard = this.recurringGuard(spec)
    if (guard) return guard

    if (this.activeLimitReached()) {
      return {
        ok: false,
        error: `Active schedule limit reached (${this.config.maxJobs}). Pause or delete an existing job first.`,
      }
    }

    const maxRuns = parseOptionalMaxRuns(input.maxRuns)
    if (maxRuns.error) return { ok: false, error: maxRuns.error }

    const expiresAt = resolveExpiresAt(input.expiresIn, spec.kind, now, this.config.defaultTtlMs)
    if (expiresAt.error) return { ok: false, error: expiresAt.error }

    const nextRunAt = computeNextRunAt(spec, now)
    if (nextRunAt === null || !Number.isFinite(new Date(nextRunAt).getTime())) {
      return { ok: false, error: 'Schedule has no upcoming execution time.' }
    }
    if (expiresAt.value !== undefined && nextRunAt >= expiresAt.value) {
      return { ok: false, error: 'Schedule expires before its first run.' }
    }

    const id = this.generateUniqueId()
    const name = deriveJobName(input.name, prompt, taskFile, id)

    const job: ScheduledJob = {
      id,
      name,
      spec,
      prompt,
      taskFile,
      status: 'active',
      expandCommands: input.expandCommands ?? this.config.expandCommands,
      createdAt: now,
      updatedAt: now,
      nextRunAt,
      runCount: 0,
      maxRuns: maxRuns.value,
      expiresAt: expiresAt.value,
      consecutiveErrors: 0,
      history: [],
    }

    return this.saveJob(job)
  }

  /** 更新已有任务（名称、调度、prompt、taskFile、maxRuns、expiresIn） */
  updateJob(idOrPrefix: string, patch: UpdateJobInput): EngineResult<ScheduledJob> {
    const resolved = this.getJob(idOrPrefix)
    if (!resolved.ok) return resolved

    const job = resolved.value
    const now = this.host.now()

    let nextSpec = job.spec
    if (
      patch.schedule !== undefined || (patch.timezone !== undefined && job.spec.kind === 'cron')
      || (patch.kind !== undefined && patch.kind !== job.spec.kind)
    ) {
      const targetSchedule = patch.schedule ?? job.spec.raw
      const parsed = parseScheduleSpec(targetSchedule, {
        now,
        minIntervalMs: this.config.minIntervalMs,
        defaultTimezone: this.config.timezone,
        timezone: patch.timezone ?? (job.spec.kind === 'cron' ? job.spec.timezone : undefined),
        explicitKind: patch.kind ?? (patch.schedule === undefined ? job.spec.kind : undefined),
      })
      if (!parsed.ok) return parsed
      nextSpec = parsed.spec
    }

    const nextPrompt = patch.prompt !== undefined ? patch.prompt.trim() : job.prompt
    const nextTaskFile = patch.taskFile !== undefined
      ? (patch.taskFile.trim() || undefined)
      : job.taskFile

    if (!nextPrompt && !nextTaskFile) {
      return { ok: false, error: 'Task must have either a prompt or a taskFile.' }
    }

    const maxRuns = patch.maxRuns === null
      ? { value: undefined }
      : patch.maxRuns !== undefined
      ? parseOptionalMaxRuns(patch.maxRuns)
      : { value: job.maxRuns }
    if ('error' in maxRuns && maxRuns.error) return { ok: false, error: maxRuns.error }

    const becomesRecurring = job.spec.kind === 'once' && nextSpec.kind !== 'once'
    if (becomesRecurring) {
      const guard = this.recurringGuard(nextSpec)
      if (guard) return guard
    }

    const expiresAt = patch.expiresIn !== undefined || (becomesRecurring && job.expiresAt === undefined)
      ? resolveExpiresAt(patch.expiresIn, nextSpec.kind, now, this.config.defaultTtlMs)
      : { value: job.expiresAt }
    if ('error' in expiresAt && expiresAt.error) return { ok: false, error: expiresAt.error }

    if (job.status === 'active' && nextSpec !== job.spec) {
      job.nextRunAt = computeNextRunAt(nextSpec, now)
      if (job.nextRunAt === null) return { ok: false, error: 'Schedule has no upcoming execution time.' }
    }
    if (job.nextRunAt !== null && expiresAt.value !== undefined && Math.max(now, job.nextRunAt) >= expiresAt.value) {
      return { ok: false, error: 'Schedule expires before its next run.' }
    }
    if (job.status === 'active' && maxRuns.value !== undefined && job.runCount >= maxRuns.value) {
      job.status = 'completed'
      job.nextRunAt = null
    }

    job.spec = nextSpec
    job.prompt = nextPrompt
    job.taskFile = nextTaskFile
    if (patch.name !== undefined && patch.name.trim()) job.name = patch.name.trim()
    if (patch.expandCommands !== undefined) job.expandCommands = patch.expandCommands
    job.maxRuns = maxRuns.value
    job.expiresAt = expiresAt.value
    job.updatedAt = now

    return this.saveJob(job)
  }

  /** 暂停任务 */
  pauseJob(idOrPrefix: string): EngineResult<ScheduledJob> {
    const resolved = this.getJob(idOrPrefix)
    if (!resolved.ok) return resolved

    const job = resolved.value
    if (job.status === 'paused') return { ok: true, value: cloneJob(job) }
    if (job.status !== 'active') {
      return { ok: false, error: `Job "${job.name}" (${job.id}) is ${job.status} and cannot be paused.` }
    }

    job.status = 'paused'
    job.nextRunAt = null
    job.updatedAt = this.host.now()
    return this.saveJob(job)
  }

  /** 恢复暂停或已过期的任务（重算下次触发时间并清零连续错误计数） */
  resumeJob(idOrPrefix: string): EngineResult<ScheduledJob> {
    const resolved = this.getJob(idOrPrefix)
    if (!resolved.ok) return resolved

    const job = resolved.value
    const now = this.host.now()
    if (job.status === 'active') return { ok: true, value: cloneJob(job) }

    const nextRunAt = computeNextRunAt(job.spec, now)

    if (nextRunAt === null) {
      return {
        ok: false,
        error: `Job "${job.name}" (${job.id}) has no future run time. Update its schedule before resuming.`,
      }
    }

    if (this.activeLimitReached()) {
      return { ok: false, error: `Active schedule limit reached (${this.config.maxJobs}).` }
    }

    if (job.expiresAt !== undefined && job.expiresAt <= now) {
      job.expiresAt = this.config.defaultTtlMs > 0 ? now + this.config.defaultTtlMs : undefined
    }
    if (job.expiresAt !== undefined && nextRunAt >= job.expiresAt) {
      return { ok: false, error: 'Schedule expires before its next run.' }
    }
    if (job.maxRuns !== undefined && job.runCount >= job.maxRuns) {
      job.maxRuns = undefined
    }

    job.status = 'active'
    job.consecutiveErrors = 0
    job.nextRunAt = nextRunAt
    job.updatedAt = now
    return this.saveJob(job)
  }

  /** 删除任务 */
  deleteJob(idOrPrefix: string): EngineResult<ScheduledJob> {
    const resolved = this.getJob(idOrPrefix)
    if (!resolved.ok) return resolved

    const job = resolved.value
    const result = this.commit({ upserts: [], removedIds: [job.id] })
    return result.ok ? resolved : result
  }

  /** 清理已完成或过期的任务；includeActive 为 true 时清空会话全部任务 */
  clearJobs(includeActive = false): number {
    const removedIds = [...this.jobs.values()]
      .filter((job) => includeActive || job.status === 'completed' || job.status === 'expired')
      .map((job) => job.id)
    if (!removedIds.length) return 0
    const result = this.commit({ upserts: [], removedIds })
    if (result.ok) return removedIds.length
    this.host.notify(result.error, 'warning')
    return 0
  }

  /** 手动立即触发一次指定任务（会话忙时排入手动队列，空闲即发） */
  runNow(idOrPrefix: string): EngineResult<{ job: ScheduledJob; queued: boolean }> {
    const resolved = this.getJob(idOrPrefix)
    if (!resolved.ok) return resolved

    const job = resolved.value
    if (!this.manualQueue.includes(job.id)) {
      this.manualQueue.push(job.id)
    }

    const dispatched = this.tryDispatchManual()
    if (this.disabledReason) return { ok: false, error: this.disabledReason }
    return { ok: true, value: { job, queued: !dispatched } }
  }

  /** 列出任务（按状态优先级与下次触发时间排序） */
  listJobs(options: { includeInactive?: boolean } = {}): ScheduledJob[] {
    const includeInactive = options.includeInactive ?? true
    const statusOrder: Record<ScheduledJob['status'], number> = {
      active: 0,
      paused: 1,
      completed: 2,
      expired: 3,
    }

    return [...this.jobs.values()]
      .filter((job) => includeInactive || job.status === 'active')
      .sort((a, b) => {
        const sd = statusOrder[a.status] - statusOrder[b.status]
        if (sd !== 0) return sd
        const an = a.nextRunAt ?? Number.MAX_SAFE_INTEGER
        const bn = b.nextRunAt ?? Number.MAX_SAFE_INTEGER
        if (an !== bn) return an - bn
        return a.createdAt - b.createdAt
      })
      .map(cloneJob)
  }

  /** 与调度和预览共用同一时钟 */
  now(): number {
    return this.host.now()
  }

  /** 单次调度检查（由定时器、agent_settled、ui_prompt_end 或测试直接调用） */
  tick(): boolean {
    if (this.disabledReason) return false

    const now = this.host.now()
    if (!this.reconcileJobs() || !this.canDispatchNow()) return false

    // print / json 模式可以执行显式的 run，但不自动唤醒
    if (this.manualQueue.length > 0) return this.tryDispatchManual()
    if (!this.automatic) return false

    // 按到期先后顺序挑出最早到期的一个任务执行（同周期仅唤醒一个，避免并发争抢）
    const dueJobs = [...this.jobs.values()]
      .filter((job) =>
        job.status === 'active'
        && job.nextRunAt !== null
        && job.nextRunAt <= now
        // 跨日、夏令时和旧存档的间隔也按实际触发时间兜住下限
        && (job.spec.kind !== 'cron' || job.lastRunAt === undefined || now - job.lastRunAt >= this.config.minIntervalMs)
      )
      .sort((a, b) => (a.nextRunAt! - b.nextRunAt!) || (a.createdAt - b.createdAt))

    const nextJob = dueJobs[0]
    if (!nextJob) return false

    return this.fireJob(nextJob, now, false)
  }

  /** 只认本次投递的启动消息；ACP 和展开后的模板、技能走用户消息通道，没有 custom details */
  onAgentRunStart(source: 'user' | Pick<ScheduleTriggerDetails, 'jobId' | 'runNumber'>) {
    const trigger = this.activeTrigger
    if (!trigger) return
    if (source === 'user') {
      if (trigger.phase === 'waiting-user') trigger.phase = 'running'
      return
    }
    if (trigger.phase !== 'waiting-custom') return
    if (trigger.id === source.jobId && trigger.runNumber === source.runNumber) trigger.phase = 'running'
  }

  /** Agent 轮次彻底稳定（agent_settled）后记录执行结果、检查熔断并续发积压任务 */
  onAgentSettled(event: { aborted: boolean; errorMessage?: string }): void {
    if (this.disabledReason) return
    if (this.isInTriggeredTurn()) {
      const outcome = event.aborted ? 'aborted' : event.errorMessage ? 'error' : 'completed'
      this.finishTrigger(outcome, event.errorMessage)
    }
    this.tick()
  }

  private finishTrigger(outcome: RunOutcome, note?: string): void {
    const trigger = this.activeTrigger
    if (!trigger) return
    this.activeTrigger = undefined

    const current = this.jobs.get(trigger.id)
    if (!current || current.runCount !== trigger.runNumber || current.lastRunAt !== trigger.startedAt) return

    const job = cloneJob(current)
    const now = this.host.now()
    job.history.push({ triggeredAt: trigger.startedAt, settledAt: outcome === 'dispatched' ? undefined : now, outcome, note })
    job.history = job.history.slice(-MAX_HISTORY)
    if (outcome === 'completed') job.consecutiveErrors = 0
    if (outcome === 'error') job.consecutiveErrors++

    const aborted = outcome === 'aborted' && this.config.pauseOnAbort
    const tooManyErrors = outcome === 'error' && this.config.maxConsecutiveErrors > 0
      && job.consecutiveErrors >= this.config.maxConsecutiveErrors
    const pause = job.status === 'active' && (aborted || tooManyErrors)
    if (pause) {
      job.status = 'paused'
      job.nextRunAt = null
    }
    job.updatedAt = now
    const result = this.saveJob(job)
    if (!result.ok) this.host.notify(result.error, 'warning')
    else if (pause) {
      const reason = aborted ? 'abort' : `${job.consecutiveErrors} consecutive errors`
      this.host.notify(`Paused schedule "${job.name}" after ${reason}. Run /schedule resume ${job.id} to re-enable.`, 'warning')
    }
  }

  private canDispatchNow(): boolean {
    if (this.activeTrigger) return false
    if (!this.host.isIdle()) return false
    if (this.host.hasPendingMessages()) return false
    if (this.host.isUiBlocked()) return false
    if (this.config.deferWhileTyping && this.host.isUserTyping()) return false
    return true
  }

  private tryDispatchManual(): boolean {
    if (this.manualQueue.length === 0 || !this.canDispatchNow()) return false

    while (this.manualQueue.length > 0) {
      const id = this.manualQueue.shift()!
      const job = this.jobs.get(id)
      if (!job) continue
      if (this.fireJob(job, this.host.now(), true)) return true
      if (!this.disabledReason) this.manualQueue.unshift(id)
      return false
    }
    return false
  }

  private fireJob(current: ScheduledJob, now: number, manual: boolean): boolean {
    const job = cloneJob(current)
    job.runCount += 1
    job.lastRunAt = now
    job.updatedAt = now

    if (!manual) {
      if (job.spec.kind === 'once' || (job.maxRuns !== undefined && job.runCount >= job.maxRuns)) {
        job.status = 'completed'
        job.nextRunAt = null
      }
      else {
        // 始终基于当前 now 向后推进，天然合并忙碌或休眠期间错过的多次积压
        const next = computeNextRunAt(job.spec, now)
        if (next === null) {
          job.status = 'completed'
          job.nextRunAt = null
        }
        else if (job.expiresAt !== undefined && next >= job.expiresAt) {
          job.status = 'expired'
          job.nextRunAt = null
        }
        else {
          job.nextRunAt = next
        }
      }
    }

    // 先记录本次消耗，再发消息；重开会话时不应重发同一轮
    const saved = this.commit({ upserts: [job], removedIds: [] })
    if (!saved.ok) return false

    const details: ScheduleTriggerDetails = {
      jobId: job.id,
      jobName: job.name,
      scheduleLabel: describeSchedule(job.spec),
      runNumber: job.runCount,
      triggeredAt: now,
      prompt: job.prompt,
      taskFile: job.taskFile,
      manual,
    }

    const useCommandDispatch = !job.taskFile
      && job.expandCommands
      && job.prompt.trimStart().startsWith('/')

    const mode = useCommandDispatch ? 'command' : this.host.triggerMode()
    const content = useCommandDispatch ? job.prompt.trim() : buildTriggerMessageContent(job, details)
    this.activeTrigger = {
      id: job.id,
      startedAt: now,
      runNumber: job.runCount,
      phase: mode === 'custom' ? 'waiting-custom' : 'waiting-user',
    }

    try {
      const result = this.host.dispatchTrigger(content, details, mode)
      if (result === 'dispatched') this.finishTrigger(result)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.finishTrigger('error', message)
      this.host.notify(`Failed to dispatch schedule "${job.name}": ${message}`, 'error')
    }
    return true
  }

  private activeLimitReached(): boolean {
    let active = 0
    for (const job of this.jobs.values()) {
      if (job.status === 'active' && ++active >= this.config.maxJobs) return true
    }
    return false
  }

  private recurringGuard(spec: ScheduleSpec): { ok: false; error: string } | undefined {
    if (!this.isInTriggeredTurn() || spec.kind === 'once' || this.config.allowRecurringFromTrigger) return
    return {
      ok: false,
      error: 'Creating recurring schedules from inside a scheduled run is blocked to prevent runaway loops. Use a one-shot ("once") follow-up instead.',
    }
  }

  private reconcileJobs(): boolean {
    const now = this.host.now()
    const changed: ScheduledJob[] = []
    for (const current of this.jobs.values()) {
      if (current.status !== 'active') continue
      const expired = current.expiresAt !== undefined && now >= current.expiresAt
      const completed = current.maxRuns !== undefined && current.runCount >= current.maxRuns
      if (!expired && !completed && current.nextRunAt !== null) continue

      const job = cloneJob(current)
      job.nextRunAt = expired || completed
        ? null
        : job.spec.kind === 'once'
        ? job.spec.runAt
        : computeNextRunAt(job.spec, now)
      if (job.nextRunAt === null) job.status = expired ? 'expired' : 'completed'
      job.updatedAt = now
      changed.push(job)
    }
    return !changed.length || this.commit({ upserts: changed, removedIds: [] }).ok
  }

  /** 按完整 ID、唯一前缀或精确名称查找，编辑副本不影响已保存的状态 */
  getJob(idOrPrefix: string): EngineResult<ScheduledJob> {
    if (this.disabledReason) return { ok: false, error: this.disabledReason }
    const key = idOrPrefix.trim()
    if (!key) return { ok: false, error: 'Provide a job ID or name.' }

    const exact = this.jobs.get(key)
    if (exact) return { ok: true, value: cloneJob(exact) }

    const lower = key.toLowerCase()
    const prefixMatches = [...this.jobs.values()].filter((job) => job.id.toLowerCase().startsWith(lower))
    if (prefixMatches.length === 1) return { ok: true, value: cloneJob(prefixMatches[0]!) }
    if (prefixMatches.length > 1) {
      const ids = prefixMatches.map((j) => `${j.id} (${j.name})`).join(', ')
      return { ok: false, error: `Ambiguous job ID prefix "${key}": matches ${ids}.` }
    }

    const nameMatches = [...this.jobs.values()].filter((job) => job.name.toLowerCase() === lower)
    if (nameMatches.length === 1) return { ok: true, value: cloneJob(nameMatches[0]!) }
    if (nameMatches.length > 1) {
      const ids = nameMatches.map((j) => j.id).join(', ')
      return { ok: false, error: `Multiple jobs named "${key}": specify ID (${ids}).` }
    }

    return { ok: false, error: `Scheduled job "${key}" not found.` }
  }

  private saveJob(job: ScheduledJob): EngineResult<ScheduledJob> {
    const result = this.commit({ upserts: [job], removedIds: [] })
    return result.ok ? { ok: true, value: cloneJob(job) } : result
  }

  /** 内存只发布已持久化的状态。提交失败不派发，也不报告修改成功 */
  private commit(changes: JobChanges): EngineResult<void> {
    try {
      this.host.persistSessionJobs(changes)
    }
    catch (error) {
      return { ok: false, error: `Could not save schedule: ${error instanceof Error ? error.message : String(error)}` }
    }
    for (const job of changes.upserts) this.jobs.set(job.id, job)
    for (const id of changes.removedIds) this.jobs.delete(id)
    if (changes.removedIds.length) this.manualQueue = this.manualQueue.filter((id) => this.jobs.has(id))
    this.host.onStateChange()
    return { ok: true, value: undefined }
  }

  private generateUniqueId(): string {
    for (let i = 0; i < 16; i++) {
      const id = randomBytes(4).toString('hex')
      if (!this.jobs.has(id)) return id
    }
    return `${Date.now().toString(16).slice(-8)}`
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}

/** 构造定时唤醒发给 LLM 的指令正文（同时支持直接 prompt 与任务清单文件巡检） */
export function buildTriggerMessageContent(job: ScheduledJob, details: ScheduleTriggerDetails): string {
  const timeText = formatDateTime(details.triggeredAt, {
    timezone: job.spec.kind === 'cron' ? job.spec.timezone : undefined,
  })
  const lines = [
    `[Scheduled task "${job.name}" (${job.id}) · run #${details.runNumber} · ${timeText}]`,
    `Schedule: ${details.scheduleLabel}`,
  ]

  if (job.taskFile) {
    lines.push(`Task file: ${job.taskFile}`)
    lines.push('')
    lines.push(
      `Read "${job.taskFile}", inspect the user's pending or due tasks, execute what is actionable, and update task status when done. If nothing needs action, reply briefly.`,
    )
    if (job.prompt) {
      lines.push('')
      lines.push(`Additional instructions: ${job.prompt}`)
    }
  }
  else {
    lines.push('')
    lines.push(job.prompt)
  }

  return lines.join('\n')
}

function parseOptionalMaxRuns(value: number | undefined): { value?: number; error?: string } {
  if (value === undefined) return { value: undefined }
  if (!Number.isInteger(value) || value < 1) {
    return { error: 'maxRuns must be a positive integer.' }
  }
  return { value }
}

function resolveExpiresAt(
  expiresIn: string | null | undefined,
  kind: ScheduleKind,
  now: number,
  defaultTtlMs: number,
): { value?: number; error?: string } {
  if (expiresIn === null || expiresIn?.toLowerCase() === 'never') {
    return { value: undefined }
  }
  if (expiresIn !== undefined) {
    const ms = parseDurationMs(expiresIn)
    if (ms === undefined || !Number.isFinite(new Date(now + ms).getTime())) {
      return { error: `Invalid expiresIn "${expiresIn}". Example: 2h, 7d, or "never".` }
    }
    return { value: now + ms }
  }
  if (kind === 'once' || defaultTtlMs <= 0) return { value: undefined }
  return { value: now + defaultTtlMs }
}

function deriveJobName(
  explicitName: string | undefined,
  prompt: string,
  taskFile: string | undefined,
  id: string,
): string {
  if (explicitName && explicitName.trim()) return explicitName.trim().slice(0, 48)
  const source = taskFile && !prompt ? `tasks:${taskFile}` : prompt || taskFile || id
  const firstLine = source.split(/\r?\n/, 1)[0]!.trim().replace(/\s+/g, ' ')
  return firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine
}

/** 调度内核与宿主环境的最小接口（方便单测注入假时钟与 mock） */
export interface SchedulerHost {
  now(): number
  isIdle(): boolean
  hasPendingMessages(): boolean
  isUiBlocked(): boolean
  isUserTyping(): boolean
  persistSessionJobs(changes: JobChanges): void
  /** 普通任务的投递方式。命令单独走宿主的模板展开流程 */
  triggerMode(): 'custom' | 'user'
  dispatchTrigger(content: string, details: ScheduleTriggerDetails, mode: 'custom' | 'user' | 'command'): 'dispatched' | void
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  onStateChange(): void
}

/** 新建任务输入参数 */
export interface CreateJobInput {
  name?: string
  kind?: ScheduleKind
  schedule?: string
  spec?: ScheduleSpec
  timezone?: string
  prompt?: string
  taskFile?: string
  maxRuns?: number
  expiresIn?: string | null
  expandCommands?: boolean
}

/** 更新任务输入参数 */
export interface UpdateJobInput {
  name?: string
  kind?: ScheduleKind
  schedule?: string
  timezone?: string
  prompt?: string
  taskFile?: string
  maxRuns?: number | null
  expiresIn?: string | null
  expandCommands?: boolean
}

/** 调度引擎统一返回类型 */
export type EngineResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string }
