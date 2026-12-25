import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences, type TUI } from '@earendil-works/pi-tui'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULTS, loadConfig } from './config'
import { registerScheduleExtension } from './index'
import { createSchedulePanelComponent } from './panel'
import { NL_FALLBACK_MESSAGE_TYPE, TRIGGER_MESSAGE_TYPE } from './renderer'
import { SESSION_CHANGE_TYPE, SESSION_ENTRY_TYPE } from './store'
import { isArr } from '../../lib/is'

const BASE_NOW = new Date(2026, 11, 18, 9, 0, 0, 0).getTime()

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as Theme

function createMockPi(initialNow = BASE_NOW, session = SessionManager.inMemory()) {
  let activeTools = ['read', 'schedule', 'write']
  let now = initialNow
  let idle = true
  let mode: ExtensionContext['mode'] = 'tui'
  let editorText = ''
  let modelProvider: string | undefined = 'openai'
  const listeners = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>()
  const tools = new Map<string, ToolDefinition<any, any>>()
  const commands = new Map<string, {
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null
  }>()
  const sentMessages: Array<{ message: any; options: any }> = []
  const sentUserMessages: Array<{ content: any; options: any }> = []
  const appendedEntries: Array<{ customType: string; data: unknown }> = []
  const statuses: Array<{ key: string; text: string | undefined }> = []
  const widgets: Array<{ key: string; content: unknown }> = []
  const notifications: Array<{ message: string; type?: string }> = []
  const emittedEvents: Array<{ name: string; payload: unknown }> = []

  const ctx = {
    cwd: session.getCwd(),
    get mode() {
      return mode
    },
    get model() {
      return modelProvider ? { provider: modelProvider, id: `${modelProvider}/test` } : undefined
    },
    hasUI: true,
    isIdle: () => idle,
    hasPendingMessages: () => false,
    sessionManager: session,
    ui: {
      theme: plainTheme,
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
      setWidget: (key: string, content: unknown) => widgets.push({ key, content }),
      getEditorText: () => editorText,
    },
  } as unknown as ExtensionCommandContext

  const pi = {
    events: {
      emit(name: string, payload: unknown) {
        emittedEvents.push({ name, payload })
      },
    },
    on(name: string, fn: (event: unknown, c: ExtensionContext) => void) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    registerTool(tool: ToolDefinition<any, any>) {
      tools.set(tool.name, tool)
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def)
    },
    registerMessageRenderer() {},
    getActiveTools: () => activeTools,
    setActiveTools: (names: string[]) => {
      activeTools = names
    },
    getCommands: () => [
      ...[...commands.keys()].map((name) => ({ name, source: 'extension' })),
      { name: 'review', source: 'prompt' },
      { name: 'skill:review', source: 'skill' },
    ],
    sendMessage(message: unknown, options?: unknown) {
      sentMessages.push({ message, options })
    },
    sendUserMessage(content: unknown, options?: unknown) {
      sentUserMessages.push({ content, options })
    },
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data })
      session.appendCustomEntry(customType, data)
    },
  } as unknown as ExtensionAPI

  const emit = (name: string, payload: unknown = {}) => Promise.all((listeners.get(name) ?? []).map((fn) => fn(payload, ctx)))

  return {
    pi,
    ctx,
    session,
    tools,
    commands,
    sentMessages,
    sentUserMessages,
    appendedEntries,
    statuses,
    widgets,
    notifications,
    emittedEvents,
    emit,
    startCustomRun: (message = sentMessages.at(-1)!.message) => emit('before_agent_start', { messageType: 'custom', message }),
    startUserRun: () => emit('before_agent_start', { messageType: 'user', prompt: sentUserMessages.at(-1)!.content }),
    setNow: (v: number) => {
      now = v
    },
    getNow: () => now,
    setIdle: (v: boolean) => {
      idle = v
    },
    setMode: (m: ExtensionContext['mode']) => {
      mode = m
    },
    setModelProvider: (p: string | undefined) => {
      modelProvider = p
    },
    setEditorText: (t: string) => {
      editorText = t
    },
  }
}

describe('config 归一化', () => {
  it('非法配置项静默回退默认值且合法覆盖生效', () => {
    const normalized = loadConfig({
      maxJobs: 999,
      minIntervalMs: 10,
      defaultScope: 'project',
      nlFallback: 'unknown',
      timezone: 'Bad/Timezone',
      commandName: '  /cron  ',
      widget: 'compact',
    })

    expect(normalized.maxJobs).toBe(DEFAULTS.maxJobs)
    expect(normalized.minIntervalMs).toBe(DEFAULTS.minIntervalMs)
    expect(normalized).not.toHaveProperty('defaultScope')
    expect(normalized.nlFallback).toBe('agent')
    expect(normalized.timezone).toBe('')
    expect(normalized.commandName).toBe('cron')
    expect(normalized.widget).toBe('compact')
  })
})

describe('schedule 扩展集成：工具、命令、策略 A 兜底与生命周期', () => {
  it('串联 schedule 工具、/schedule 快捷语法、补全、状态栏、弹窗门控与策略 A 自然语言兜底', async () => {
    const env = createMockPi(BASE_NOW)
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, {
      now: env.getNow,
      enableTimer: false,
    })

    await env.emit('session_start', { type: 'session_start', reason: 'startup' })

    // 1. Agent 调用 schedule 工具创建任务
    const tool = env.tools.get('schedule')!
    const createRes = await tool.execute(
      'tc-1',
      { action: 'create', schedule: '5m', prompt: 'Check build status', name: 'ci-watch' },
      undefined,
      undefined,
      env.ctx as any,
    )
    expect(createRes.content[0]).toMatchObject({ type: 'text' })
    const receiptText = (createRes.content[0] as { text: string }).text
    expect(receiptText).toContain('Created schedule "ci-watch"')
    expect(receiptText).toContain('Every 5m')
    expect(receiptText).toContain('Upcoming:')

    // 状态栏自动上报倒计时文本并提示管理命令入口
    expect(env.statuses.at(-1)?.text).toContain('1 job')
    expect(env.statuses.at(-1)?.text).toContain('ci-watch')
    expect(env.statuses.at(-1)?.text).toContain('/schedule')

    // 2. /schedule 补全包含模板与 pause 后的任务 ID
    const cmd = env.commands.get('schedule')!
    const rootItems = cmd.getArgumentCompletions?.('') ?? []
    expect(rootItems.some((item) => item.value === 'weekdays 09:30 ')).toBe(true)

    const createdId = engine.listJobs()[0]!.id
    const pauseItems = cmd.getArgumentCompletions?.('pause ') ?? []
    expect(pauseItems.some((item) => item.value === `pause ${createdId}`)).toBe(true)

    // 3. 弹窗阻塞期间不触发，ui_prompt_end 立即触发
    env.setNow(BASE_NOW + 5 * 60_000)
    env.emit('ui_prompt_start', { type: 'ui_prompt_start', kind: 'custom' })
    expect(engine.tick()).toBe(false)
    expect(env.sentMessages).toHaveLength(0)

    env.emit('ui_prompt_end', { type: 'ui_prompt_end', kind: 'custom' })
    expect(env.sentMessages).toHaveLength(1)
    expect(env.sentMessages[0]!.message.customType).toBe(TRIGGER_MESSAGE_TYPE)
    expect(env.sentMessages[0]!.options).toEqual({ triggerTurn: true })
    await env.startCustomRun()
    env.emit('agent_settled', { type: 'agent_settled', aborted: false })

    // 4. 策略 A：/schedule 收到纯自然语言时转交当前 Agent（忙碌时自动走 followUp）
    env.setIdle(false)
    await cmd.handler('每周五下午五点提醒我发周报', env.ctx)
    expect(env.sentMessages).toHaveLength(2)
    expect(env.sentMessages[1]!.message.customType).toBe(NL_FALLBACK_MESSAGE_TYPE)
    expect(env.sentMessages[1]!.message.content).toContain('每周五下午五点提醒我发周报')
    expect(env.sentMessages[1]!.options).toEqual({ triggerTurn: true, deliverAs: 'followUp' })

    // 5. /schedule widget on 渲染下方紧凑任务条，session_shutdown 清空状态栏与 widget
    await cmd.handler('widget on', env.ctx)
    expect(isArr(env.widgets.at(-1)?.content)).toBe(true)

    env.emit('session_shutdown', { type: 'session_shutdown', reason: 'quit' })
    expect(env.statuses.at(-1)).toEqual({ key: 'schedule', text: undefined })
    expect(env.widgets.at(-1)).toEqual({ key: 'schedule', content: undefined })
  })

  it('同一轮结算时多个扩展同时唤醒，只有对应任务和轮次能写入定时执行结果', async () => {
    const env = createMockPi()
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow, enableTimer: false })
    await env.emit('session_start')
    engine.createJob({ schedule: '1m', prompt: 'test' })
    env.setNow(BASE_NOW + 60_000)
    await env.emit('agent_settled', { aborted: false })
    const { message } = env.sentMessages[0]!

    for (
      const unrelated of [
        { customType: 'pi-exts:bg-finished' },
        { ...message, details: { ...message.details, jobId: 'another' } },
        { ...message, details: { ...message.details, runNumber: 2 } },
      ]
    ) {
      await env.startCustomRun(unrelated)
      expect(engine.isInTriggeredTurn()).toBe(false)
      await env.emit('agent_settled', { aborted: false })
      expect(engine.listJobs()[0].history).toEqual([])
    }

    await env.startCustomRun(message)
    expect(engine.isInTriggeredTurn()).toBe(true)
    await env.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'API 500' }] })
    await env.emit('agent_settled', { aborted: false })
    expect(engine.listJobs()[0]).toMatchObject({ consecutiveErrors: 1, history: [{ outcome: 'error', note: 'API 500' }] })
    expect(env.sentMessages).toHaveLength(1)
  })

  it('扩展命令只记为已发出，不等待不存在的轮次；模板与技能仍串行等待', async () => {
    const env = createMockPi()
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow, enableTimer: false })
    await env.emit('session_start')
    for (const prompt of ['/schedule list', '/review src', '/skill:review', 'next']) {
      engine.createJob({ schedule: '+10s', prompt })
    }
    env.setNow(BASE_NOW + 10_000)
    expect(engine.tick()).toBe(true)
    expect(engine.getJob('/schedule list')).toMatchObject({ value: { history: [{ outcome: 'dispatched' }] } })
    expect(engine.tick()).toBe(true)
    expect(engine.tick()).toBe(false)
    await env.startUserRun()
    env.emit('agent_settled', { aborted: false })
    expect(env.sentUserMessages.map((msg) => msg.content)).toEqual(['/schedule list', '/review src', '/skill:review'])
    expect(engine.tick()).toBe(false)
    await env.startUserRun()
    env.emit('agent_settled', { aborted: false })
    expect(env.sentMessages).toHaveLength(1)
    expect(engine.getJob('/review src')).toMatchObject({ value: { history: [{ outcome: 'completed' }] } })
  })

  it('命令发送抛错也释放等待状态，并记录错误', async () => {
    const env = createMockPi()
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow, enableTimer: false })
    await env.emit('session_start')
    env.pi.sendUserMessage = () => {
      throw new Error('Send failed')
    }
    engine.createJob({ schedule: '+10s', prompt: '/schedule list' })
    engine.createJob({ schedule: '+11s', prompt: 'next' })
    env.setNow(BASE_NOW + 12_000)
    engine.tick()
    expect(engine.getJob('/schedule list')).toMatchObject({ value: { history: [{ outcome: 'error', note: 'Send failed' }] } })
    expect(engine.tick()).toBe(true)
    expect(env.sentMessages).toHaveLength(1)
  })

  it.each(['print', 'json'] as const)('%s 模式不因弹窗关闭或轮次结束自动唤醒', async (mode) => {
    const env = createMockPi()
    env.setMode(mode)
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow })
    await env.emit('session_start')
    engine.createJob({ schedule: '+10s', prompt: 'next' })
    env.setNow(BASE_NOW + 10_000)
    env.emit('ui_prompt_end')
    env.emit('agent_settled', { aborted: false })
    expect(env.sentMessages).toHaveLength(0)
    expect(engine.listJobs()[0]?.runCount).toBe(0)
    env.emit('session_shutdown')
  })

  it('连续一次性任务的会话日志按轮次线性增长，重载后保留历史、删除和更新', async () => {
    const env = createMockPi()
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow, enableTimer: false })
    await env.emit('session_start')
    const run = () => {
      for (let i = 0; i < 25; i++) {
        engine.createJob({ schedule: '+1m', prompt: 'tick' })
        env.setNow(env.getNow() + 60_000)
        engine.tick()
        env.startCustomRun()
        env.emit('agent_settled', { aborted: false })
      }
    }
    run()
    const bytes = JSON.stringify(env.appendedEntries).length
    run()
    expect(JSON.stringify(env.appendedEntries).length).toBeLessThan(bytes * 2.2)
    engine.deleteJob(engine.listJobs()[0]!.id)
    engine.createJob({ name: 'pending', schedule: '10m', prompt: 'test' })
    engine.pauseJob('pending')
    await env.emit('session_shutdown', { reason: 'reload' })
    await env.emit('session_start', { reason: 'reload' })
    expect(engine.listJobs()).toHaveLength(50)
    expect(engine.listJobs().filter((job) => job.history[0]?.outcome === 'completed')).toHaveLength(49)
    expect(engine.getJob('pending')).toMatchObject({ value: { status: 'paused' } })
  })

  it('切到更早的分支不撤销任务、重发已执行的任务，也不丢失正在等待的轮次', async () => {
    const env = createMockPi()
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow, enableTimer: false })
    await env.emit('session_start', { reason: 'startup' })
    engine.createJob({ schedule: '+1m', prompt: 'run once' })
    const beforeRun = env.session.getLeafId()!
    engine.createJob({ schedule: '10m', prompt: 'keep me' })
    env.setNow(BASE_NOW + 60_000)
    expect(engine.tick()).toBe(true)
    await env.startCustomRun()
    env.session.branch(beforeRun)
    await env.emit('session_tree')
    await env.emit('agent_settled', { aborted: false })
    expect(env.sentMessages).toHaveLength(1)
    expect(engine.getJob('run once')).toMatchObject({ value: { status: 'completed', history: [{ outcome: 'completed' }] } })
    env.session.branch(beforeRun)
    env.session.appendSessionInfo('another branch')
    await env.emit('session_shutdown', { reason: 'reload' })
    await env.emit('session_start', { reason: 'reload' })
    expect(engine.tick()).toBe(false)
    expect(engine.listJobs().map((job) => job.name)).toEqual(['keep me', 'run once'])
  })

  it('ACP 模型下定时唤醒改走 sendUserMessage，切回普通模型自动恢复 custom 卡片，自然语言给出明确提示', async () => {
    const env = createMockPi(BASE_NOW)
    env.setModelProvider('acp')
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, {
      now: env.getNow,
      enableTimer: false,
    })

    await env.emit('session_start', { type: 'session_start', reason: 'startup' })

    // 1. ACP 下普通定时任务：走 sendUserMessage（expandPromptTemplates: false），不发 custom 消息
    const cmd = env.commands.get('schedule')!
    await cmd.handler('+15s Check ACP status', env.ctx)
    env.setNow(BASE_NOW + 15_000)
    expect(engine.tick()).toBe(true)
    expect(env.sentMessages).toHaveLength(0)
    expect(env.sentUserMessages).toHaveLength(1)
    expect(env.sentUserMessages[0]!.content).toContain('Check ACP status')
    expect(env.sentUserMessages[0]!.options).toEqual({ expandPromptTemplates: false })
    await env.startCustomRun({ customType: 'pi-exts:bg-finished' })
    await env.emit('agent_settled', { aborted: true })
    expect(engine.listJobs()[0]!.history).toEqual([])
    await env.startUserRun()
    env.emit('agent_settled', { type: 'agent_settled', aborted: false })
    expect(engine.listJobs()[0]!.history[0]?.outcome).toBe('completed')

    // 2. ACP 下以 / 开头的命令任务：仍展开模板
    await cmd.handler('+15s /status', env.ctx)
    env.setNow(BASE_NOW + 30_000)
    expect(engine.tick()).toBe(true)
    expect(env.sentUserMessages).toHaveLength(2)
    expect(env.sentUserMessages[1]!.content).toBe('/status')
    expect(env.sentUserMessages[1]!.options).toEqual({ expandPromptTemplates: true })
    await env.startUserRun()
    env.emit('agent_settled', { type: 'agent_settled', aborted: false })

    // 3. ACP 下 /schedule 自然语言：友好 warning 提示，不发 custom 消息也不空转
    const notifBefore = env.notifications.length
    await cmd.handler('每天早上九点检查依赖', env.ctx)
    expect(env.sentMessages).toHaveLength(0)
    expect(env.sentUserMessages).toHaveLength(2)
    expect(env.notifications.length).toBe(notifBefore + 1)
    expect(env.notifications.at(-1)?.type).toBe('warning')
    expect(env.notifications.at(-1)?.message).toContain('ACP')

    // 4. 动态通过 model_select 切回普通模型后，定时唤醒恢复 custom 卡片
    env.emit('model_select', {
      type: 'model_select',
      model: { provider: 'anthropic', id: 'claude-sonnet' },
      previousModel: { provider: 'acp', id: 'agy/gemini' },
      source: 'set',
    })
    await cmd.handler('+15s Back to normal model', env.ctx)
    env.setNow(BASE_NOW + 45_000)
    expect(engine.tick()).toBe(true)
    expect(env.sentMessages).toHaveLength(1)
    expect(env.sentMessages[0]!.message.customType).toBe(TRIGGER_MESSAGE_TYPE)
    expect(env.sentUserMessages).toHaveLength(2)
  })

  it('打字顺延到期时状态栏显示 due (typing) 并发出 warning 语义色，触发后自动恢复', async () => {
    const env = createMockPi(BASE_NOW)
    const { engine, syncUi } = registerScheduleExtension(env.pi, DEFAULTS, {
      now: env.getNow,
      enableTimer: false,
    })

    await env.emit('session_start', { type: 'session_start', reason: 'startup' })
    const cmd = env.commands.get('schedule')!
    await cmd.handler('15s ping', env.ctx)

    // 正在输入框打字且刚好到期：顺延不触发，状态栏变 due (typing) 并通知 statusline 变 warning 橙色
    env.setEditorText('writing a long prompt')
    env.setNow(BASE_NOW + 15_000)
    expect(engine.tick()).toBe(false)
    syncUi()

    expect(env.statuses.at(-1)?.text).toContain('due (typing)')
    expect(env.emittedEvents.at(-1)).toEqual({
      name: 'statusline:status-tone',
      payload: { key: 'schedule', tone: 'warning' },
    })

    // 清空输入框后立刻触发，下一次未到期自动清除 warning 语义色
    env.setEditorText('')
    expect(engine.tick()).toBe(true)
    expect(env.emittedEvents.at(-1)).toEqual({
      name: 'statusline:status-tone',
      payload: { key: 'schedule', tone: undefined },
    })
  })
})

function createPersistedSession() {
  const dir = mkdtempSync(join(tmpdir(), 'pi-schedule-session-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const session = SessionManager.create(dir, join(dir, 'sessions'))
  session.appendMessage({ role: 'user', content: 'start', timestamp: BASE_NOW })
  return session
}

async function openWindow(session: SessionManager, reason = 'startup') {
  const env = createMockPi(BASE_NOW, session)
  const { engine } = registerScheduleExtension(env.pi, DEFAULTS, { now: env.getNow, enableTimer: false })
  await env.emit('session_start', { reason })
  return { ...env, engine }
}

describe('会话隔离与调度权', () => {
  it('同目录新会话、fork 和 clone 都不继承任务，派生会话能独立创建和恢复', async () => {
    const session = createPersistedSession()
    const original = await openWindow(session)
    const dir = session.getSessionDir()
    const file = session.getSessionFile()!
    const result = original.engine.createJob({ name: 'original', schedule: '+1m', prompt: 'check' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const tool = original.tools.get('schedule')!
    expect(tool.parameters.properties).not.toHaveProperty('scope')
    expect(tool.parameters.properties).not.toHaveProperty('shared')

    const clone = SessionManager.open(file, dir)
    clone.createBranchedSession(clone.getLeafId()!)
    const cwd = session.getCwd()
    for (const other of [SessionManager.create(cwd, dir), SessionManager.forkFrom(file, cwd, dir), clone]) {
      const window = await openWindow(other)
      expect(window.engine.listJobs()).toEqual([])
      expect(window.engine.runNow(result.value.id).ok).toBe(false)
      window.setNow(BASE_NOW + 60_000)
      expect(window.engine.tick()).toBe(false)
      expect(window.engine.createJob({ schedule: '+1m', prompt: 'independent' }).ok).toBe(true)
      await window.emit('session_shutdown', { reason: 'reload' })
      const reloaded = await openWindow(other, 'reload')
      expect(reloaded.engine.listJobs().map((job) => job.name)).toEqual(['independent'])
      await reloaded.emit('session_shutdown')
    }
    expect(original.engine.listJobs().map((job) => job.name)).toEqual(['original'])
    await original.emit('session_shutdown')
  })

  it('第二个窗口仅停用调度，原窗口退出、切分支或重载扩展都不接管，重开才恢复', async () => {
    const session = createPersistedSession()
    const file = session.getSessionFile()!
    const dir = session.getSessionDir()
    const first = await openWindow(session)
    first.engine.createJob({ schedule: '+1m', prompt: 'only once' })
    const second = await openWindow(SessionManager.open(file, dir))
    expect(second.pi.getActiveTools()).toEqual(['read', 'write'])
    const command = second.commands.get('schedule')!
    for (const args of ['', 'run only once', '5m check', 'remind me later']) {
      await command.handler(args, second.ctx)
      expect(second.notifications.at(-1)?.message).toMatch(/disabled.*reopen/i)
    }
    const tool = second.tools.get('schedule')!
    const response = await tool.execute('blocked', { action: 'create', schedule: '1m', prompt: 'no' }, undefined, undefined, second.ctx as any)
    expect(response).toMatchObject({ isError: true })
    first.setNow(BASE_NOW + 60_000)
    second.setNow(first.getNow())
    await second.emit('session_tree')
    expect(second.engine.tick()).toBe(false)
    expect(first.engine.tick()).toBe(true)
    await first.startCustomRun()
    await first.emit('agent_settled', { aborted: false })
    await first.emit('session_shutdown')
    await first.emit('session_shutdown')
    await second.emit('ui_prompt_end')
    await second.emit('agent_settled', { aborted: false })
    expect(second.engine.runNow('only once').ok).toBe(false)
    expect(second.sentMessages).toHaveLength(0)
    expect(second.appendedEntries).toHaveLength(0)
    second.session.appendSessionInfo('written on the old branch')
    await second.emit('session_shutdown', { reason: 'reload' })
    const reloaded = await openWindow(second.session, 'reload')
    expect(reloaded.pi.getActiveTools()).not.toContain('schedule')
    await reloaded.emit('session_shutdown')
    const reopened = await openWindow(SessionManager.open(file, dir), 'resume')
    reopened.setNow(first.getNow())
    expect(reopened.engine.getJob('only once')).toMatchObject({ value: { status: 'completed', runCount: 1 } })
    expect(reopened.engine.tick()).toBe(false)
    expect(reopened.engine.createJob({ schedule: '1m', prompt: 'available' }).ok).toBe(true)
    await reopened.emit('session_shutdown')
  })

  it('会话目录被移走后停止调度，不发送任务或误报已排队，清除倒计时', async () => {
    const session = createPersistedSession()
    const owner = await openWindow(session)
    owner.engine.createJob({ schedule: '1m', prompt: 'pending' })
    expect(owner.statuses.at(-1)?.text).toContain('pending')
    renameSync(session.getSessionDir(), join(session.getCwd(), 'moved'))
    expect(owner.engine.runNow('pending')).toMatchObject({ ok: false, error: expect.stringMatching(/disabled/i) })
    expect(owner.statuses.at(-1)?.text).toBeUndefined()
    owner.setNow(BASE_NOW + 60_000)
    expect(owner.engine.tick()).toBe(false)
    expect(owner.sentMessages).toHaveLength(0)
    await owner.emit('session_shutdown')
  })

  it('Pi 预读会话后原窗口才提交执行记录，接管时不能从旧内存重发', async () => {
    const session = createPersistedSession()
    const owner = await openWindow(session)
    owner.engine.createJob({ schedule: '+1m', prompt: 'one' })
    const stale = SessionManager.open(session.getSessionFile()!, session.getSessionDir())
    owner.setNow(BASE_NOW + 60_000)
    expect(owner.engine.tick()).toBe(true)
    await owner.emit('session_shutdown')
    const next = await openWindow(stale, 'resume')
    next.setNow(owner.getNow())
    expect(next.engine.tick()).toBe(false)
    expect(next.engine.getJob('one')).toMatchObject({ value: { runCount: 1, status: 'completed' } })
    await next.emit('session_shutdown')
  })

  it('兼容原会话的旧快照和无标记增量，不在 fork 中执行来源不明的记录', async () => {
    const session = createPersistedSession()
    const legacy = {
      id: 'deadbeef',
      name: 'legacy',
      prompt: 'legacy',
      status: 'active',
      scope: 'session',
      spec: { kind: 'interval', intervalMs: 600_000, raw: '10m' },
      nextRunAt: BASE_NOW + 600_000,
    }
    session.appendCustomEntry(SESSION_ENTRY_TYPE, { version: 1, jobs: [legacy, { ...legacy, id: 'project', scope: 'project' }] })
    session.appendCustomEntry(SESSION_CHANGE_TYPE, { upserts: [{ ...legacy, id: 'abcd1234', name: 'added' }], removedIds: [] })
    const original = await openWindow(session)
    expect(original.engine.listJobs().map((job) => job.name)).toEqual(['legacy', 'added'])
    const dir = session.getSessionDir()
    const fork = await openWindow(SessionManager.forkFrom(session.getSessionFile()!, session.getCwd(), dir))
    expect(fork.engine.listJobs()).toEqual([])
    await original.emit('session_shutdown')
    await fork.emit('session_shutdown')
  })
})

describe('panel 交互管理面板与零记忆新建向导', () => {
  it('通过向导输入 cron 实时显示人话翻译与未来 3 次触发时间，创建后直接关闭返回聊天页，并支持列表暂停与立即运行', async () => {
    const env = createMockPi(BASE_NOW)
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, {
      now: env.getNow,
      enableTimer: false,
    })
    await env.emit('session_start', { type: 'session_start', reason: 'startup' })

    let closed = false
    const createdNames: string[] = []
    const fakeTui = { requestRender() {} } as unknown as TUI
    const panel = createSchedulePanelComponent(engine, DEFAULTS, fakeTui, plainTheme, () => {
      closed = true
    }, {
      now: env.getNow,
      onCreated: (job) => {
        createdNames.push(job.name)
      },
    })

    const screen = () => stripTerminalSequences(panel.render(100).join('\n'))

    expect(screen()).toContain('No scheduled tasks yet.')

    // 按 'a' 进入向导，选第 4 项（Custom Cron expression）
    panel.handleInput!('a')
    panel.handleInput!('\x1b[B')
    panel.handleInput!('\x1b[B')
    panel.handleInput!('\x1b[B')
    panel.handleInput!('\r')

    // 逐字输入 "30 9 * * 1-5" 验证下方实时人话反译与未来触发时间预览
    for (const ch of '30 9 * * 1-5') panel.handleInput!(ch)
    const preview = screen()
    expect(preview).toContain('✓')
    expect(preview).toContain('09:30')
    expect(preview).toContain('Next:')

    // 回车进入任务内容输入
    panel.handleInput!('\r')
    for (const ch of 'Check PRs') panel.handleInput!(ch)
    panel.handleInput!('\r')

    expect(screen()).not.toMatch(/scope|claim|project/i)
    // 名称留空回车直接创建，并立即关闭面板返回聊天页
    panel.handleInput!('\r')
    expect(closed).toBe(true)
    expect(engine.listJobs()).toHaveLength(1)
    expect(engine.listJobs()[0]!.prompt).toBe('Check PRs')
    expect(createdNames).toEqual(['Check PRs'])

    // 重新打开管理面板，验证列表视图中的暂停/恢复与立即运行
    let closed2 = false
    const listPanel = createSchedulePanelComponent(engine, DEFAULTS, fakeTui, plainTheme, () => {
      closed2 = true
    }, {
      now: env.getNow,
    })
    expect(stripTerminalSequences(listPanel.render(100).join('\n'))).toContain('Check PRs')

    // 按 'p' 暂停，再按 'p' 恢复
    listPanel.handleInput!('p')
    expect(engine.listJobs()[0]!.status).toBe('paused')
    listPanel.handleInput!('p')
    expect(engine.listJobs()[0]!.status).toBe('active')

    // 按 'r' 立即触发并关闭面板
    listPanel.handleInput!('r')
    expect(closed2).toBe(true)
    expect(env.sentMessages).toHaveLength(1)
  })

  it('向导选择 One-shot 输入裸时长 15s：按创建完成时刻起算，不会因写任务耗时导致关面板立刻误触发', async () => {
    const env = createMockPi(BASE_NOW)
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, {
      now: env.getNow,
      enableTimer: false,
    })
    await env.emit('session_start', { type: 'session_start', reason: 'startup' })
    env.emit('ui_prompt_start', { type: 'ui_prompt_start', kind: 'custom' })

    let closed = false
    const fakeTui = { requestRender() {} } as unknown as TUI
    const panel = createSchedulePanelComponent(engine, DEFAULTS, fakeTui, plainTheme, () => {
      closed = true
    }, {
      now: env.getNow,
    })

    // 1. 按 'a' → 选第 2 项（One-shot timer）
    panel.handleInput!('a')
    panel.handleInput!('\x1b[B')
    panel.handleInput!('\r')

    // 2. 选最后一项（Custom delay or time…，共 6 项，下移 5 次）
    for (let i = 0; i < 5; i++) panel.handleInput!('\x1b[B')
    panel.handleInput!('\r')

    for (const ch of '0s') panel.handleInput!(ch)
    expect(stripTerminalSequences(panel.render(100).join('\n'))).toContain('Invalid relative delay')
    panel.handleInput!('\x7f')
    panel.handleInput!('\x7f')

    // 3. 输入裸时长 "15s"（不带 +），验证仍识别为 once 而非 interval
    for (const ch of '15s') panel.handleInput!(ch)
    panel.handleInput!('\r')

    // 4. 模拟用户在写任务描述和命名的过程中花费了 25 秒（已远超 15 秒）
    env.setNow(BASE_NOW + 25_000)
    for (const ch of 'Say hello') panel.handleInput!(ch)
    panel.handleInput!('\r')
    panel.handleInput!('\r')

    expect(closed).toBe(true)
    const job = engine.listJobs()[0]!
    expect(job.spec.kind).toBe('once')
    // 严格从创建完成时刻（BASE_NOW + 25s）起算 +15s = BASE_NOW + 40s
    expect(job.nextRunAt).toBe(BASE_NOW + 40_000)

    // 5. 关闭面板触发 ui_prompt_end 时，绝不会立刻误执行
    env.emit('ui_prompt_end', { type: 'ui_prompt_end', kind: 'custom' })
    expect(env.sentMessages).toHaveLength(0)

    // 6. 满 15 秒后才准时执行
    env.setNow(BASE_NOW + 40_000)
    expect(engine.tick()).toBe(true)
    expect(env.sentMessages).toHaveLength(1)
  })

  it('RPC 模式下仍正常调度，但不再推送无用的 status/widget UI', async () => {
    const env = createMockPi()
    env.setMode('rpc')
    const { engine } = registerScheduleExtension(env.pi, DEFAULTS, {
      now: env.getNow,
      enableTimer: false,
    })

    await env.emit('session_start', { type: 'session_start', reason: 'startup' })
    const cmd = env.commands.get('schedule')!
    await cmd.handler('+15s ping', env.ctx)
    expect(env.statuses).toHaveLength(0)
    expect(env.widgets).toHaveLength(0)

    env.setNow(BASE_NOW + 15_000)
    expect(engine.tick()).toBe(true)
    expect(env.sentMessages).toHaveLength(1)

    await env.emit('session_shutdown')
    expect(env.statuses).toHaveLength(0)
    expect(env.widgets).toHaveLength(0)
  })
})
