import { describe, expect, it } from 'vitest'
import { DEFAULTS } from './config'
import { previewJobRuns } from './parser'
import { ScheduleEngine, type SchedulerHost } from './scheduler'
import type { JobChanges, ScheduleConfig, ScheduleTriggerDetails } from './types'

interface MockHostState {
  now: number
  idle: boolean
  pendingMessages: boolean
  uiBlocked: boolean
  userTyping: boolean
  persistedSession: JobChanges[]
  dispatched: Array<{
    content: string
    details: ScheduleTriggerDetails
    mode: 'user' | 'command' | 'custom'
  }>
  notifications: Array<{ message: string; type?: string }>
  stateChanges: number
}

function createHarness(configOverrides: Partial<ScheduleConfig> = {}) {
  const state: MockHostState = {
    now: new Date(2026, 11, 18, 9, 0, 0, 0).getTime(),
    idle: true,
    pendingMessages: false,
    uiBlocked: false,
    userTyping: false,
    persistedSession: [],
    dispatched: [],
    notifications: [],
    stateChanges: 0,
  }

  const host: SchedulerHost = {
    now: () => state.now,
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pendingMessages,
    isUiBlocked: () => state.uiBlocked,
    isUserTyping: () => state.userTyping,
    persistSessionJobs: (changes) => state.persistedSession.push(changes),
    triggerMode: () => 'custom',
    dispatchTrigger: (content, details, mode) => {
      state.dispatched.push({ content, details, mode })
      engine.onAgentRunStart(mode === 'custom' ? details : 'user')
    },
    notify: (message, type) => state.notifications.push({ message, type }),
    onStateChange: () => {
      state.stateChanges += 1
    },
  }

  const config: ScheduleConfig = { ...DEFAULTS, ...configOverrides }
  const engine = new ScheduleEngine(config, host)
  engine.start([], { enableTimer: false })

  return { engine, state }
}

describe('ScheduleEngine 调度、门控与安全护栏', () => {
  it('按固定间隔触发并自动合并忙碌/休眠期间的积压次数', () => {
    const { engine, state } = createHarness()
    const created = engine.createJob({ schedule: '5m', prompt: 'Check CI' })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    // 还没到 5 分钟不触发
    state.now += 4 * 60_000
    expect(engine.tick()).toBe(false)
    expect(state.dispatched).toHaveLength(0)

    // 跳过 35 分钟（积压 7 次）：仅合并触发 1 次，且下一次推到 now + 5m
    state.now += 31 * 60_000
    expect(engine.tick()).toBe(true)
    expect(state.dispatched).toHaveLength(1)
    expect(state.dispatched[0]!.details.runNumber).toBe(1)

    engine.onAgentSettled({ aborted: false })
    expect(state.dispatched).toHaveLength(1)

    const updated = engine.getJob(created.value.id)
    expect(updated.ok).toBe(true)
    if (updated.ok) {
      expect(updated.value.nextRunAt).toBe(state.now + 5 * 60_000)
      expect(updated.value.history).toHaveLength(1)
      expect(updated.value.history[0]!.outcome).toBe('completed')
    }
  })

  it('在忙碌、排队消息、弹窗阻塞与输入草稿期间严格门控，解除后立即触发', () => {
    const { engine, state } = createHarness({ deferWhileTyping: true })
    engine.createJob({ schedule: '+1m', prompt: 'One-shot check' })

    state.now += 60_000

    state.idle = false
    expect(engine.tick()).toBe(false)
    state.idle = true

    state.pendingMessages = true
    expect(engine.tick()).toBe(false)
    state.pendingMessages = false

    state.uiBlocked = true
    expect(engine.tick()).toBe(false)
    state.uiBlocked = false

    state.userTyping = true
    expect(engine.tick()).toBe(false)
    state.userTyping = false

    // 所有门控解除后触发一次性任务并自动 completed
    expect(engine.tick()).toBe(true)
    expect(state.dispatched).toHaveLength(1)
    engine.onAgentSettled({ aborted: false })

    const jobs = engine.listJobs()
    expect(jobs[0]!.status).toBe('completed')
    expect(jobs[0]!.nextRunAt).toBeNull()
  })

  it('同刻到期的多个任务按先后顺序串行触发，不并发抢占', () => {
    const { engine, state } = createHarness()
    engine.createJob({ name: 'first', schedule: '+1m', prompt: 'Task 1' })
    state.now += 1000
    engine.createJob({ name: 'second', schedule: '+1m', prompt: 'Task 2' })

    state.now += 120_000
    expect(engine.tick()).toBe(true)
    expect(state.dispatched).toHaveLength(1)
    expect(state.dispatched[0]!.details.jobName).toBe('first')

    // 还在运行中时再次 tick 不会并发触发第二个
    expect(engine.tick()).toBe(false)
    expect(state.dispatched).toHaveLength(1)

    // 第一个 settle 后立即续发第二个
    engine.onAgentSettled({ aborted: false })
    expect(state.dispatched).toHaveLength(2)
    expect(state.dispatched[1]!.details.jobName).toBe('second')
  })

  it('支持 maxRuns、TTL 过期、Esc 中断自动暂停、连续失败熔断与递归新建拦截', () => {
    const { engine, state } = createHarness({
      pauseOnAbort: true,
      maxConsecutiveErrors: 2,
      allowRecurringFromTrigger: false,
    })

    // 1. maxRuns 达上限自动 completed
    const capped = engine.createJob({ name: 'capped', schedule: '1m', prompt: 'Run twice', maxRuns: 2 })
    expect(capped.ok).toBe(true)
    if (!capped.ok) return

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    // 定时回调轮次内：禁止新建循环任务，允许新建 once 自调度
    expect(engine.createJob({ schedule: '5m', prompt: 'loop bomb' }).ok).toBe(false)
    const selfPaced = engine.createJob({ name: 'followup', schedule: '+10m', prompt: 'check once more' })
    expect(selfPaced.ok).toBe(true)
    engine.onAgentSettled({ aborted: false })

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    engine.onAgentSettled({ aborted: false })
    expect(engine.getJob(capped.value.id)).toMatchObject({ ok: true, value: { status: 'completed', runCount: 2 } })

    // 2. 用户 Esc 中断：显式开启 pauseOnAbort 时自动暂停，默认 false 时仅中止本次不暂停
    const abortJob = engine.createJob({ name: 'abortable', schedule: '1m', prompt: 'Will abort' })
    expect(abortJob.ok).toBe(true)
    if (!abortJob.ok) return

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    engine.onAgentSettled({ aborted: true })
    expect(engine.getJob(abortJob.value.id)).toMatchObject({ ok: true, value: { status: 'paused' } })

    const defaultHarness = createHarness()
    const keepActiveJob = defaultHarness.engine.createJob({ name: 'keep-active', schedule: '1m', prompt: 'Abort once' })
    expect(keepActiveJob.ok).toBe(true)
    if (!keepActiveJob.ok) return
    defaultHarness.state.now += 60_000
    expect(defaultHarness.engine.tick()).toBe(true)
    defaultHarness.engine.onAgentSettled({ aborted: true })
    expect(defaultHarness.engine.getJob(keepActiveJob.value.id)).toMatchObject({
      ok: true,
      value: { status: 'active' },
    })

    // 3. 连续失败 2 次自动暂停熔断
    const flaky = engine.createJob({ name: 'flaky', schedule: '1m', prompt: 'Will fail' })
    expect(flaky.ok).toBe(true)
    if (!flaky.ok) return

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    engine.onAgentSettled({ aborted: false, errorMessage: 'API 500' })
    expect(engine.getJob(flaky.value.id)).toMatchObject({ ok: true, value: { status: 'active', consecutiveErrors: 1 } })

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    engine.onAgentSettled({ aborted: false, errorMessage: 'API 502' })
    expect(engine.getJob(flaky.value.id)).toMatchObject({ ok: true, value: { status: 'paused', consecutiveErrors: 2 } })

    // 4. TTL 自动过期
    const expiring = engine.createJob({ name: 'ttl', schedule: '1m', prompt: 'Expire soon', expiresIn: '2m' })
    expect(expiring.ok).toBe(true)
    if (!expiring.ok) return

    state.now += 3 * 60_000
    engine.tick()
    expect(engine.getJob(expiring.value.id)).toMatchObject({ ok: true, value: { status: 'expired' } })
  })

  it('修改任务内容不重排时间，预览遵循已排定的时间、剩余次数和过期边界', () => {
    const { engine, state } = createHarness()
    const first = state.now + 60_000
    engine.createJob({ name: 'build', schedule: '1m', prompt: 'Check', maxRuns: 2 })
    state.now += 40_000
    const renamed = engine.updateJob('build', { name: 'review', prompt: 'Review' })
    expect(renamed).toMatchObject({ ok: true, value: { nextRunAt: first } })
    if (!renamed.ok) return
    expect(previewJobRuns(renamed.value, state.now)).toEqual([first, first + 60_000])
    expect(previewJobRuns({ ...renamed.value, expiresAt: first + 60_000 }, state.now)).toEqual([first])

    state.now = first
    expect(engine.tick()).toBe(true)
    engine.onAgentSettled({ aborted: false })
    expect(previewJobRuns(engine.listJobs()[0]!, state.now)).toEqual([first + 60_000])
    engine.pauseJob('review')
    expect(previewJobRuns(engine.listJobs()[0]!, state.now)).toEqual([])
  })

  it('把一次性任务改为循环任务同样校验递归与默认 TTL，拒绝无效修改时保留原状态', () => {
    const { engine, state } = createHarness({ defaultTtlMs: 120_000 })
    engine.createJob({ schedule: '+10s', prompt: 'Start' })
    state.now += 10_000
    engine.tick()
    engine.createJob({ name: 'check', schedule: '+1m', prompt: 'Check' })
    expect(engine.updateJob('check', { schedule: '1m' }).ok).toBe(false)
    engine.onAgentSettled({ aborted: false })
    expect(engine.updateJob('check', { schedule: '2m' }).ok).toBe(false)
    expect(engine.getJob('check')).toMatchObject({ value: { spec: { kind: 'once' } } })
    expect(engine.updateJob('check', { schedule: '1m' })).toMatchObject({
      ok: true,
      value: { expiresAt: state.now + 120_000 },
    })
    expect(engine.createJob({ kind: 'once', schedule: '0s', prompt: 'invalid' }).ok).toBe(false)
    expect(engine.listJobs()).toHaveLength(2)
  })

  it('批量清理只提交一次会话增量，已删除任务不会在空闲时从手动队列复活', () => {
    const { engine, state } = createHarness()
    engine.createJob({ schedule: '+1m', prompt: 'done' })
    engine.createJob({ schedule: '5m', prompt: 'active' })
    state.now += 60_000
    engine.tick()
    engine.onAgentSettled({ aborted: false })
    state.idle = false
    engine.runNow('done')
    engine.runNow('active')
    expect(engine.clearJobs()).toBe(1)
    expect(engine.listJobs().map((job) => job.name)).toEqual(['active'])
    engine.createJob({ schedule: '+1m', prompt: 'new' })
    const before = state.persistedSession.length
    expect(engine.clearJobs(true)).toBe(2)
    expect(state.persistedSession).toHaveLength(before + 1)
    state.idle = true
    expect(engine.tick()).toBe(false)
    expect(state.dispatched).toHaveLength(1)
  })

  it('区分 slash 命令展开与任务清单文件（taskFile）巡检正文', () => {
    const { engine, state } = createHarness()
    engine.createJob({ name: 'slash-job', schedule: '+1m', prompt: '/review src/index.ts' })
    engine.createJob({ name: 'checklist', schedule: '+2m', taskFile: '.pi/tasks.md', prompt: 'Focus on P0' })

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    expect(state.dispatched[0]!.mode).toBe('command')
    expect(state.dispatched[0]!.content).toBe('/review src/index.ts')
    engine.onAgentSettled({ aborted: false })

    state.now += 60_000
    expect(engine.tick()).toBe(true)
    expect(state.dispatched[1]!.mode).toBe('custom')
    expect(state.dispatched[1]!.content).toContain('Read ".pi/tasks.md"')
    expect(state.dispatched[1]!.content).toContain('Focus on P0')
  })
})
