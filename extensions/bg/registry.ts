import { randomUUID } from 'node:crypto'
import { type BgConfig, MAX_TIMER_SECONDS } from './config'
import { plainText, pruneLogs, TaskLog } from './logs'
import { runShell } from './process'

const MAX_HISTORY = 100
const CHECK_RESOLUTION_MS = 1000

/** 每个扩展实例独占一份任务列表。不读其他窗口的状态，也不从历史日志恢复执行权 */
export class TaskRegistry {
  private readonly tasks = new Map<string, Task>()
  private readonly running = new Map<Task, { controller: AbortController; done: Promise<void> }>()
  private checkTimer?: ReturnType<typeof setTimeout>
  private closing?: Promise<void>
  private pruned = false

  constructor(private readonly host: TaskHost) {}

  list() {
    return [...this.tasks.values()].filter(({ state }) => isActive(state) || state.visibility !== 'hidden').reverse()
  }

  resolve(id?: string) {
    if (!id?.trim()) throw new Error('A background task ID is required.')
    // clear 只影响列表；已发出的完成消息仍能用 ID 找回日志
    const matches = [...this.tasks.values()].filter((task) => task.id.startsWith(id.trim()))
    if (!matches.length) throw new Error(`Unknown background task: ${id}`)
    if (matches.length > 1) throw new Error(`Ambiguous background task ID: ${id}`)
    return matches[0]
  }

  start(input: StartOptions): Task {
    if (this.closing) throw new Error('Background tasks are shutting down.')
    const command = input.command.trim()
    if (!command || command.includes('\0')) throw new Error('A valid shell command is required.')
    const timeout = input.timeoutSeconds
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMER_SECONDS)) {
      throw new Error(`Timeout must be between 1 and ${MAX_TIMER_SECONDS} seconds.`)
    }

    const log = new TaskLog(this.host.config)
    if (!this.pruned) {
      this.pruned = true
      void pruneLogs(this.host.config).catch((error) => this.report(error))
    }
    let id = randomUUID().slice(0, 8)
    while (this.tasks.has(id)) id = randomUUID().slice(0, 8)

    const label = plainText(input.name?.trim() || command).replace(/\s+/g, ' ').trim()
    const controller = new AbortController()
    const startedAt = Date.now()
    const autoCheck = input.autoCheck ?? (input.source === 'agent')
    const task: Task = {
      id,
      command,
      source: input.source,
      timeoutSeconds: timeout,
      log,
      name: label.length > 72 ? `${label.slice(0, 71)}…` : label,
      startedAt,
      state: { status: 'running', nextCheckAt: this.firstCheckAt(autoCheck, startedAt) },
    }

    this.tasks.set(id, task)
    this.running.set(task, { controller, done: this.execute(task, controller) })
    this.scheduleChecks()
    this.host.changed()
    return task
  }

  /** 命令和工具共用同一个开关。重复开启不推迟下一次检查 */
  setAutoCheck(id: string | undefined, enabled: boolean): Task {
    const task = this.resolve(id)
    const active = this.running.get(task)
    if (!active || active.controller.signal.aborted || task.state.status !== 'running') {
      throw new Error(`Task ${task.id} is not running.`)
    }
    if (enabled === (task.state.nextCheckAt !== undefined)) return task
    task.state.nextCheckAt = this.firstCheckAt(enabled)
    this.scheduleChecks()
    return task
  }

  /** 同一秒启动或开启的任务合并唤醒。仅首次对齐整秒，后续从实际检查时间算起 */
  private firstCheckAt(enabled: boolean, now = Date.now()) {
    if (!enabled) return undefined
    return Math.ceil(now / CHECK_RESOLUTION_MS) * CHECK_RESOLUTION_MS + this.host.config.checkIntervalMs
  }

  private pendingCompletions() {
    const pending: Task[] = []
    for (const task of this.tasks.values()) {
      if (task.source === 'agent' && !isActive(task.state) && !task.state.agentSeen) pending.push(task)
    }
    return pending
  }

  /** 待通知的任务不占历史名额。送达或读完日志后，再按结束顺序保留最近的记录 */
  private trimHistory() {
    if (this.tasks.size - this.running.size <= MAX_HISTORY) return false
    let retained = 0
    let removed = false
    for (const task of [...this.tasks.values()].reverse()) {
      if (isActive(task.state) || !task.state.agentSeen) continue
      if (++retained <= MAX_HISTORY) continue
      this.tasks.delete(task.id)
      removed = true
    }
    return removed
  }

  /** 一个窗口只设一个定时器，同时驱动进度检查和待合并的完成通知 */
  private scheduleChecks() {
    clearTimeout(this.checkTimer)
    if (this.closing) return
    let next = Infinity
    for (const task of this.running.keys()) {
      if (task.state.status === 'running') next = Math.min(next, task.state.nextCheckAt ?? Infinity)
    }
    if (this.pendingCompletions().length) next = Math.min(next, Date.now() + CHECK_RESOLUTION_MS)
    if (next === Infinity) return
    // 仅已到期或有待发完成通知但暂时不能发送时延后重试，不给别的任务重新加一秒等待
    const remaining = next - Date.now()
    const delay = remaining > 0 ? Math.min(remaining, MAX_TIMER_SECONDS * 1000) : CHECK_RESOLUTION_MS
    this.checkTimer = setTimeout(() => this.tick(), delay)
    this.checkTimer.unref()
  }

  private tick() {
    if (this.closing) return
    this.flushNotifications()
    this.checkProgress()
  }

  /** 默认等到空闲才唤醒模型。Esc 中断时只把本批写入会话，不留给定时器重新唤醒 */
  flushNotifications(target: 'agent' | 'context' = 'agent') {
    if (this.closing) return
    const pending = this.pendingCompletions()
    if (!pending.length) return
    try {
      if (target === 'agent' && !this.host.canCheck()) return
      // 发送前先标记已告知，避免回调重入或抛错时重复唤醒模型
      for (const task of pending) {
        if (!isActive(task.state)) task.state.agentSeen = true
      }
      this.host.completed(pending, target)
    }
    catch (error) {
      this.report(error)
    }
    finally {
      this.scheduleChecks()
      if (this.trimHistory()) this.host.changed()
    }
  }

  private checkProgress() {
    if (this.closing) return
    try {
      // 忙时只保留到期时间，下次重新取仍在运行且开启检查的任务，不排队旧消息
      if (!this.host.canCheck()) return
      const now = Date.now()
      const due: Task[] = []
      for (const [task, { controller }] of this.running) {
        const { state } = task
        if (state.status !== 'running' || state.nextCheckAt === undefined || state.nextCheckAt > now) continue
        const timedOut = task.timeoutSeconds !== undefined && task.startedAt + task.timeoutSeconds * 1000 <= now
        if (controller.signal.aborted || timedOut) continue
        state.nextCheckAt = now + this.host.config.checkIntervalMs
        due.push(task)
      }
      if (due.length) this.host.check(due)
    }
    catch (error) {
      this.report(error)
    }
    finally {
      this.scheduleChecks()
    }
  }

  /** 手动重跑始终是新任务，不继承模型唤醒 */
  rerun(task: Task) {
    if (isActive(task.state)) throw new Error('Task is still running.')
    return this.start({ command: task.command, name: task.name, timeoutSeconds: task.timeoutSeconds, source: 'user' })
  }

  private async execute(task: Task, controller: AbortController) {
    const timer = task.timeoutSeconds === undefined ? undefined : setTimeout(() => {
      controller.abort('timeout')
    }, task.timeoutSeconds * 1000)
    let exitCode: number | null = null
    let reason: string | undefined
    try {
      const result = await runShell({ ...this.host.shell, command: task.command, signal: controller.signal, log: task.log })
      exitCode = result.exitCode
      if (result.signal) reason = result.signal
    }
    catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
    finally {
      clearTimeout(timer)
      this.running.delete(task)
      this.scheduleChecks()
    }

    const stopped = controller.signal.reason === 'stop'
    if (controller.signal.reason === 'timeout') reason = `Timed out after ${task.timeoutSeconds}s`
    if (stopped) reason = undefined
    const agentAck = task.state.status === 'stopping' && Boolean(task.state.agentSeen)
    task.state = {
      status: stopped ? 'stopped' : exitCode === 0 && !reason ? 'completed' : 'failed',
      exitCode,
      reason,
      endedAt: Date.now(),
      visibility: 'unread',
      agentSeen: task.source === 'user' || agentAck,
    }
    if (this.closing) return
    // 按结束顺序保留历史，不能让跑了很久的任务刚结束就被淘汰
    this.tasks.delete(task.id)
    this.tasks.set(task.id, task)
    if (task.state.agentSeen) this.trimHistory()
    try {
      if (task.source === 'user') this.host.completed([task], 'user')
      else this.flushNotifications()
      this.host.changed()
    }
    catch (error) {
      this.report(error)
    }
  }

  private report(error: unknown) {
    if (!this.closing) this.host.warn(error instanceof Error ? error.message : String(error))
  }

  async stop(task: Task, options: StopOptions = {}) {
    const active = this.running.get(task)
    if (!active) throw new Error(`Task ${task.id} has already ended.`)
    if (task.state.status === 'running') {
      // 超时可能已发出信号但进程还在退出。保留首次中止原因，仍记录谁会收到工具结果
      task.state = { status: 'stopping', agentSeen: options.agentInitiated }
      if (!active.controller.signal.aborted) active.controller.abort('stop')
      this.host.changed()
    }
    else if (task.state.status === 'stopping' && options.agentInitiated) {
      task.state.agentSeen = true
    }
    await active.done
  }

  markSeen(task: Task) {
    if (isActive(task.state) || task.state.visibility !== 'unread') return
    task.state.visibility = 'read'
    this.host.changed()
  }

  /** 标记模型已通过结束后的工具结果确认该任务，不再重复发送完成通知 */
  markAgentSeen(task: Task) {
    if (isActive(task.state) || task.state.agentSeen) return
    task.state.agentSeen = true
    this.scheduleChecks()
    if (this.trimHistory()) this.host.changed()
  }

  /** 只隐藏已结束的面板记录，不影响按 ID 读取和待发通知 */
  clear() {
    let count = 0
    for (const { state } of this.tasks.values()) {
      if (isActive(state) || state.visibility === 'hidden') continue
      state.visibility = 'hidden'
      count++
    }
    if (count) this.host.changed()
    return count
  }

  shutdown() {
    if (this.closing) return this.closing
    const active = [...this.running.values()]
    this.closing = Promise.all(active.map((item) => item.done)).then(() => this.tasks.clear())
    clearTimeout(this.checkTimer)
    for (const { controller } of active) controller.abort('stop')
    return this.closing
  }
}

/** 正在停止的任务也必须保留，直到进程树退出且日志写完 */
export function isActive(state: TaskState): state is ActiveState {
  return state.status === 'running' || state.status === 'stopping'
}

interface TaskHost {
  config: BgConfig
  shell: { cwd: string; shellPath?: string; shellCommandPrefix?: string }
  changed: () => void
  canCheck: () => boolean
  check: (tasks: Task[]) => void
  completed: (tasks: Task[], target: 'user' | 'agent' | 'context') => void
  warn: (message: string) => void
}

interface StartOptions {
  command: string
  name?: string
  timeoutSeconds?: number
  /**
   * 是否定期唤醒模型检查进度
   * @default 仅模型启动时开启
   */
  autoCheck?: boolean
  source: 'user' | 'agent'
}

interface StopOptions {
  /** 由模型工具发起停止时，工具返回值本身已包含终态，无需再额外唤醒模型 */
  agentInitiated?: boolean
}

type ActiveState =
  | { status: 'running'; nextCheckAt?: number }
  | { status: 'stopping'; agentSeen?: boolean }

type TaskState = ActiveState | {
  status: 'completed' | 'failed' | 'stopped'
  exitCode: number | null
  reason?: string
  endedAt: number
  /** 面板可见性和未读提示，与模型是否收到结果相互独立 */
  visibility: 'unread' | 'read' | 'hidden'
  /** 模型已通过通知或结束后工具读取确认完成 */
  agentSeen: boolean
}

export interface Task {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly source: StartOptions['source']
  readonly timeoutSeconds?: number
  readonly startedAt: number
  readonly log: TaskLog
  state: TaskState
}
