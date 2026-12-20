import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  KeybindingsManager,
  MessageRenderer,
  Theme,
} from '@earendil-works/pi-coding-agent'
import { getKeybindings, stripTerminalSequences, type TUI, visibleWidth } from '@earendil-works/pi-tui'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { createBgCommand } from './command'
import bg from './index'
import type { createPanel } from './panel'
import { renderOutput } from './renderer'
import type { createBgTool } from './tool'

const theme = {
  fg: (_: string, text: string) => text,
  bg: (_: string, text: string) => text,
  bold: (text: string) => text,
} as Theme

const BG_ANSI: Record<string, string> = {
  toolErrorBg: '\x1b[48;2;51;32;42m',
  selectedBg: '\x1b[48;2;49;50;68m',
  customMessageBg: '\x1b[48;2;34;34;54m',
}

const styledTheme = {
  fg: (_: string, text: string) => text,
  bg: (color: string, text: string) => `${BG_ANSI[color] ?? ''}${text}\x1b[49m`,
  getBgAnsi: (color: string) => BG_ANSI[color] ?? '',
  bold: (text: string) => text,
} as unknown as Theme

function setup(mode: ExtensionContext['mode'] = 'tui') {
  const root = mkdtempSync(join(tmpdir(), 'pi-bg-window-'))
  const agent = join(root, 'agent')
  vi.stubEnv('PI_CODING_AGENT_DIR', agent)
  const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void>()
  const sendMessage = vi.fn()
  const emit = vi.fn()
  const setActiveTools = vi.fn()
  const tools: ReturnType<typeof createBgTool>[] = []
  const commands = new Map<string, ReturnType<typeof createBgCommand>>()
  const messageRenderers = new Map<string, MessageRenderer<unknown>>()
  const api = {
    getSettings: () => ({ shellCommandPrefix: 'export BG_TEST_LABEL=project' }),
    getActiveTools: () => ['bg', 'read'],
    setActiveTools,
    registerCommand: commands.set.bind(commands),
    registerTool: (tool: ReturnType<typeof createBgTool>) => tools.push(tool),
    registerMessageRenderer: (type: string, renderer: MessageRenderer<unknown>) => messageRenderers.set(type, renderer),
    sendMessage,
    on: hooks.set.bind(hooks),
    events: { emit },
  } as unknown as ExtensionAPI
  bg(api)
  const panelSize = { rows: 24 }
  const tui = { terminal: panelSize, requestRender: vi.fn() } as unknown as TUI
  let panel: ReturnType<typeof createPanel>
  const done = vi.fn(() => panel.dispose())
  const ui = {
    notify: vi.fn(),
    setStatus: vi.fn(),
    confirm: vi.fn().mockResolvedValue(false),
    custom(build: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: () => void) => typeof panel) {
      panel?.dispose()
      panel = build(tui, theme, getKeybindings() as KeybindingsManager, done)
    },
  }
  const isIdle = vi.fn(() => true)
  const hasPendingMessages = vi.fn(() => false)
  const ctx = { ui, mode, hasUI: true, cwd: root, isIdle, hasPendingMessages } as unknown as ExtensionCommandContext & ExtensionToolContext
  const start = () => hooks.get('session_start')!({}, ctx)
  const settle = (aborted = false) => hooks.get('agent_settled')!({ aborted }, ctx)
  const close = () => hooks.get('session_shutdown')!({ reason: 'reload' }, ctx)
  start()
  onTestFinished(async () => {
    panel?.dispose()
    await close()
    rmSync(root, { recursive: true, force: true })
  })
  const execute = async (args: Parameters<typeof tools[0]['execute']>[1]) => {
    const result = await tools[0].execute('call', args, undefined, undefined, ctx)
    return result.content.find((part) => part.type === 'text')!.text
  }
  const command = (input: string) => commands.get('bg')!.handler(input, ctx)
  const render = (width = 80) => panel.render(width).map(stripTerminalSequences)
  const key = (data: string) => panel.handleInput(data)
  return {
    tools,
    commands,
    execute,
    command,
    close,
    start,
    settle,
    messageRenderers,
    ui,
    sendMessage,
    emit,
    setActiveTools,
    agent,
    root,
    render,
    key,
    panelSize,
    done,
    isIdle,
    hasPendingMessages,
  }
}

const longCommand = `node -e 'setInterval(() => {}, 1000)'`
const fiveMinutes = 300_000

function setupChecks() {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  return setup()
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('/bg 和 bg 工具', () => {
  it('只提供一个命令和一个工具，模型任务结束后唤醒一次，日志按最后几行取', async () => {
    const { tools, commands, execute, ui, sendMessage, emit, root, agent } = setup()
    expect(tools.map((tool) => tool.name)).toEqual(['bg'])
    expect([...commands.keys()]).toEqual(['bg'])
    const receipt = await execute({ action: 'run', command: `printf '%s\\n' 1 2 3 4 5 6 7 8 "$BG_TEST_LABEL"; exit 2` })
    const id = receipt.split(' ')[1]
    expect(receipt).toContain(join(agent, 'cache', 'bg'))
    expect(existsSync(join(root, '.pi'))).toBe(false)
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('failed (exit 2)') }), {
      triggerTurn: true,
      deliverAs: 'followUp',
    })
    expect(ui.setStatus).toHaveBeenCalledWith('bg', '/bg · 1 running')
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 failed')
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', {
      key: 'bg',
      spans: [{ target: '1 failed', tone: 'error' }],
    })
    const tail = await execute({ action: 'logs', id, lines: 2 })
    expect(tail.endsWith('[Earlier output omitted]\n8\nproject')).toBe(true)
    const all = await execute({ action: 'logs', id })
    for (const expanded of [true, false]) {
      expect(renderOutput(all, expanded, theme).render(80).join('\n')).toContain('project')
    }
    expect(await execute({ action: 'status' })).toContain(id)
    await expect(execute({ action: 'kill', id })).rejects.toThrow('already ended')
  })

  it('手动命令保留引号和管道，不唤醒模型；清除记录不删文件', async () => {
    const { command, execute, ui, sendMessage, agent, emit } = setup()
    await command(`printf 'a b' | tr a-z A-Z`)
    const id = ui.notify.mock.calls[0][0].split(' ')[1]
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 done'))
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', {
      key: 'bg',
      spans: [{ target: '1 done', tone: 'success' }],
    })
    expect(await execute({ action: 'logs', id })).toContain('A B')
    await command(`logs ${id}`)
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', undefined)
    await command('clear')
    expect(await execute({ action: 'status' })).toBe('No background tasks.')
    expect(readdirSync(join(agent, 'cache', 'bg'))).toHaveLength(1)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('默认每 5 分钟合并到期任务，跳过手动启动和显式关闭检查的服务', async () => {
    const { command, execute, sendMessage, close } = setupChecks()
    await command(longCommand)
    await execute({ action: 'run', name: 'Server', command: longCommand, autoCheck: false })
    await execute({ action: 'run', name: 'Build', command: longCommand })
    await execute({ action: 'run', name: 'Tests', command: longCommand })
    vi.advanceTimersByTime(fiveMinutes - 1)
    expect(sendMessage).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [message, options] = sendMessage.mock.calls[0]
    expect(options).toEqual({ triggerTurn: true, deliverAs: 'followUp' })
    expect(message.customType).toBe('pi-exts:bg-check')
    expect(message.content).toContain('Build')
    expect(message.content).toContain('Tests')
    expect(message.content).toContain('running for 5m 0s · no output yet')
    expect(message.content).not.toContain('Server')
    expect(message.content).not.toContain(longCommand)
    vi.advanceTimersByTime(fiveMinutes)
    expect(sendMessage).toHaveBeenCalledTimes(2)
    await close()
    vi.advanceTimersByTime(fiveMinutes)
    expect(sendMessage).toHaveBeenCalledTimes(2)
  })

  it('一次检查实际发出时间偏晚，不给每轮检查再多加一秒', async () => {
    const { execute, sendMessage } = setupChecks()
    await execute({ action: 'run', command: longCommand })
    vi.setSystemTime(50)
    vi.advanceTimersByTime(fiveMinutes)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(fiveMinutes)
    expect(sendMessage).toHaveBeenCalledTimes(2)
  })

  it('临近检查时间时启动其他任务，不推迟原任务的检查', async () => {
    const { execute, sendMessage } = setupChecks()
    await execute({ action: 'run', name: 'Existing', command: longCommand })
    vi.advanceTimersByTime(fiveMinutes - 100)
    await execute({ action: 'run', name: 'Later', command: longCommand })
    vi.advanceTimersByTime(100)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const { content } = sendMessage.mock.calls[0][0]
    expect(content).toContain('Existing')
    expect(content).not.toContain('Later')
  })

  it('人和模型按 ID 改同一个开关，重复开启不延期，关闭不影响结束通知', async () => {
    const { command, commands, execute, sendMessage, ui } = setupChecks()
    const receipt = await execute({ action: 'run', command: longCommand })
    const id = receipt.split(' ')[1]
    expect(receipt).toContain('autoCheck on')
    const prefix = id.slice(0, 3)
    const complete = commands.get('bg')!.getArgumentCompletions
    expect(complete(`update ${prefix}`)?.[0].value).toBe(`update ${id}`)
    expect(complete(`update ${id} autoCheck of`)?.[0].value).toBe(`update ${id} autoCheck off`)
    await command(`update ${prefix} autoCheck off`)
    expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('autoCheck off'), 'info')
    expect(await execute({ action: 'status', id })).toContain('autoCheck off')
    vi.advanceTimersByTime(fiveMinutes)
    expect(sendMessage).not.toHaveBeenCalled()

    expect(await execute({ action: 'update', id: prefix, autoCheck: true })).toContain('autoCheck on')
    vi.advanceTimersByTime(fiveMinutes / 2)
    await command(`update ${id} autoCheck on`)
    vi.advanceTimersByTime(fiveMinutes / 2)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    await command(`update ${id} autoCheck off`)
    await execute({ action: 'kill', id })
    expect(sendMessage.mock.calls.map(([message]) => message.customType)).toEqual(['pi-exts:bg-check'])
    await expect(execute({ action: 'update', id, autoCheck: true })).rejects.toThrow('not running')
    const shortReceipt = await execute({ action: 'run', command: 'printf ok', autoCheck: false })
    const shortId = shortReceipt.split(' ')[1]
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
    expect(sendMessage.mock.calls[1][0].customType).toBe('pi-exts:bg-finished')
    expect(sendMessage.mock.calls[1][0].content).toContain(shortId)
  })

  it('忙时不积压检查，空闲时只唤醒一次并重新核对开关和结束状态', async () => {
    const { command, execute, ui, sendMessage, isIdle, hasPendingMessages } = setupChecks()
    const manual = async () => {
      await command(longCommand)
      const id = ui.notify.mock.calls.at(-1)![0].split(' ')[1]
      await execute({ action: 'update', id, autoCheck: true })
      return id
    }
    const keep = await manual()
    const disabled = await manual()
    const ended = await manual()
    isIdle.mockReturnValue(false)
    vi.advanceTimersByTime(fiveMinutes * 3)
    await execute({ action: 'update', id: disabled, autoCheck: false })
    await execute({ action: 'kill', id: ended })
    isIdle.mockReturnValue(true)
    hasPendingMessages.mockReturnValue(true)
    vi.advanceTimersByTime(2000)
    expect(sendMessage).not.toHaveBeenCalled()
    hasPendingMessages.mockReturnValue(false)
    vi.advanceTimersByTime(1000)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const { content } = sendMessage.mock.calls[0][0]
    expect(content).toContain(keep)
    expect(content).not.toContain(disabled)
    expect(content).not.toContain(ended)
    await execute({ action: 'kill', id: keep })
    vi.advanceTimersByTime(fiveMinutes)
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('update 拒绝无效参数，不把错误用法当作命令执行，也不重置硬超时', async () => {
    const { command, execute, ui, sendMessage } = setupChecks()
    const receipt = await execute({ action: 'run', command: longCommand, timeoutSeconds: 300 })
    const id = receipt.split(' ')[1]
    await command(`update ${id} autoCheck maybe`)
    expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Usage:'), 'error')
    await expect(execute({ action: 'update', id })).rejects.toThrow('autoCheck')
    await expect(execute({ action: 'update', autoCheck: true })).rejects.toThrow('ID')
    await expect(execute({ action: 'update', id, autoCheck: true, timeoutSeconds: 500 })).rejects.toThrow('only supports')
    vi.advanceTimersByTime(1000)
    await command(`update ${id} autoCheck off`)
    await execute({ action: 'update', id, autoCheck: true })
    vi.advanceTimersByTime(fiveMinutes - 1000)
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
    expect(sendMessage.mock.calls[0][0].content).toContain('Timed out after 300s')
  })

  it('底部列表和短日志按内容收紧，直接打开日志按 Esc 即关闭', async () => {
    const { command, key, render, done, ui } = setup()
    await command('printf ready')
    const id = ui.notify.mock.calls[0][0].split(' ')[1]
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 done'))
    await command('')
    const list = render(60)
    expect(list[0]).toBe('─'.repeat(60))
    expect(list.at(-1)).toBe(list[0])
    expect(list.join('\n')).toContain('printf ready')
    key('\x1b')
    expect(done).toHaveBeenCalledTimes(1)

    await command(`logs ${id}`)
    await vi.waitFor(() => expect(render().some((row) => row.trim() === 'ready')).toBe(true))
    const logs = render()
    expect(logs[0]).toBe('─'.repeat(80))
    expect(logs.at(-1)).toBe(logs[0])
    expect(logs).not.toContain('')
    expect(logs.join('\n')).toContain('Esc Close')
    key('\x1b')
    expect(done).toHaveBeenCalledTimes(2)
  })

  it('在 80×24 显示最新日志和操作提示，滚动、恢复跟随、缩放后位置正确', async () => {
    const { command, key, render, panelSize, ui } = setup()
    await command(`node -e 'for(let i=1;i<=80;i++) console.log("测试输出-"+i)'`)
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 done'))
    await command('')
    key('\r')
    await vi.waitFor(() => expect(render().join('\n')).toContain('测试输出-80'))
    expect(render().at(-2)).toContain('Esc Back')
    key('\x1b[A')
    expect(render().join('\n')).not.toContain('测试输出-80')
    key('f')
    expect(render().join('\n')).toContain('测试输出-80')
    for (const [width, height] of [[1, 8], [15, 12], [40, 15], [80, 24], [100, 30], [120, 40]]) {
      panelSize.rows = height
      const rows = render(width)
      expect(rows.length).toBeLessThanOrEqual(height)
      expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true)
      if (width >= 40) expect(rows.join('\n')).toContain('测试输出-80')
    }
    key('\x1b')
    expect(render().join('\n')).toContain('Background tasks')
    key('r')
    expect(render().join('\n')).toContain('running')
  })

  it('确认停止前有新任务插入，仍只停止最初选中的任务；取消不停止', async () => {
    const { command, key, render, execute } = setup()
    const run = (name: string) => execute({ action: 'run', name, command: longCommand })
    const original = (await run('Original')).split(' ')[1]
    await command('')
    key('k')
    expect(render().join('\n')).toContain('Enter Stop')
    key('\x1b')
    expect(await execute({ action: 'status', id: original })).toContain('running')
    key('k')
    const newcomer = (await run('Other')).split(' ')[1]
    expect(render().find((row) => row.includes('›'))).toContain('Original')
    key('\r')
    await vi.waitFor(async () => expect(await execute({ action: 'status', id: original })).toContain('stopped'))
    expect(await execute({ action: 'status', id: newcomer })).toContain('running')
  })

  it('底部状态栏保留 /bg 前缀，并同时上报运行中与失败计数配色；仅已停止时清空高亮片段', async () => {
    const { execute, command, ui, emit } = setup()
    const runningId = (await execute({ action: 'run', command: longCommand })).split(' ')[1]
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 running')
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', {
      key: 'bg',
      spans: [{ target: '1 running', tone: 'warning' }],
    })
    const failedId = (await execute({ action: 'run', command: 'exit 1' })).split(' ')[1]
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 running · 1 failed'))
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', {
      key: 'bg',
      spans: [
        { target: '1 running', tone: 'warning' },
        { target: '1 failed', tone: 'error' },
      ],
    })
    await execute({ action: 'kill', id: runningId })
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 failed · 1 stopped')
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', {
      key: 'bg',
      spans: [{ target: '1 failed', tone: 'error' }],
    })
    await command(`logs ${failedId}`)
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 stopped')
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', {
      key: 'bg',
      spans: undefined,
    })
  })

  it('忙时完成的多个模型任务合并成一条通知，跳过结束后已读日志和主动停止的任务', async () => {
    const { execute, isIdle, settle, sendMessage } = setup()
    isIdle.mockReturnValue(false)
    const runWhileBusy = async (name: string, cmd: string) => (await execute({ action: 'run', name, command: cmd })).split(' ')[1]
    const seenWhileRunning = await runWhileBusy('ReadEarly', `node -e 'setTimeout(() => console.log("late"), 200)'`)
    await execute({ action: 'logs', id: seenWhileRunning })
    const readAfterDone = await runWhileBusy('AlreadyRead', 'printf done')
    const unreadFailed = await runWhileBusy('UnreadFail', 'exit 3')
    const killed = await runWhileBusy('Killed', longCommand)
    await vi.waitFor(async () => {
      expect(await execute({ action: 'status', id: readAfterDone })).toContain('completed')
      expect(await execute({ action: 'status', id: unreadFailed })).toContain('failed')
      expect(await execute({ action: 'status', id: seenWhileRunning })).toContain('completed')
    })
    await execute({ action: 'logs', id: readAfterDone })
    await execute({ action: 'kill', id: killed })
    expect(sendMessage).not.toHaveBeenCalled()

    isIdle.mockReturnValue(true)
    settle()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [message] = sendMessage.mock.calls[0]
    expect(message.customType).toBe('pi-exts:bg-finished')
    expect(message.content).toContain('2 background tasks finished (1 completed, 1 failed)')
    expect(message.content).toContain(seenWhileRunning)
    expect(message.content).toContain(unreadFailed)
    expect(message.content).not.toContain(readAfterDone)
    expect(message.content).not.toContain(killed)
    settle()
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('Esc 时把积压结果一次写入会话，不在定时器补发；之后完成的任务仍正常唤醒', async () => {
    const { execute, isIdle, settle, sendMessage, ui } = setupChecks()
    isIdle.mockReturnValue(false)
    await execute({ action: 'run', command: 'exit 2' })
    await execute({ action: 'run', command: 'printf ok' })
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 failed · 1 done'))
    isIdle.mockReturnValue(true)
    await settle(true)
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: 'pi-exts:bg-finished',
        display: true,
        content: expect.stringContaining('2 background tasks finished'),
      }),
      expect.objectContaining({ triggerTurn: false }),
    )
    vi.advanceTimersByTime(5000)
    await settle()
    expect(sendMessage).toHaveBeenCalledTimes(1)

    await execute({ action: 'run', command: 'printf later' })
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
    expect(sendMessage.mock.calls[1][1].triggerTurn).toBe(true)
  })

  it('clear 隐藏列表和未读数，不吞掉待发结果；清理前后的任务都能按 ID 读日志', async () => {
    const { execute, command, ui, isIdle, hasPendingMessages, settle, sendMessage } = setupChecks()
    isIdle.mockReturnValue(false)
    const run = async (cmd: string) => (await execute({ action: 'run', command: cmd })).split(' ')[1]
    const failed = await run('printf error; exit 2')
    const read = await run('printf checked')
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', '/bg · 1 failed · 1 done'))
    await command('clear')
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', undefined)
    expect(await execute({ action: 'status' })).toBe('No background tasks.')
    await command('clear')
    expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Cleared 0'), 'info')
    expect(await execute({ action: 'logs', id: read })).toContain('checked')

    isIdle.mockReturnValue(true)
    hasPendingMessages.mockReturnValue(true)
    await settle()
    vi.advanceTimersByTime(2000)
    expect(sendMessage).not.toHaveBeenCalled()
    hasPendingMessages.mockReturnValue(false)
    vi.advanceTimersByTime(1000)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [message, options] = sendMessage.mock.calls[0]
    expect(options.triggerTurn).toBe(true)
    expect(message.content).toContain(failed)
    expect(message.content).not.toContain(read)
    expect(await execute({ action: 'logs', id: failed })).toContain('error')
    expect(await execute({ action: 'status' })).toBe('No background tasks.')
  })

  it('超时已发出终止信号但进程尚未退出时，kill 返回超时失败且不重复通知', async () => {
    const { execute, isIdle, settle, sendMessage } = setupChecks()
    isIdle.mockReturnValue(false)
    const id = (await execute({ action: 'run', command: longCommand, timeoutSeconds: 1 })).split(' ')[1]
    vi.advanceTimersByTime(1000)
    expect(await execute({ action: 'kill', id })).toContain('failed: Timed out after 1s')
    isIdle.mockReturnValue(true)
    await settle()
    vi.advanceTimersByTime(2000)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('合并完成通知按 tool-group 全宽折叠条渲染，展开显示清单和日志路径，兼容旧单对象 details', () => {
    const { messageRenderers } = setup()
    const renderFinished = messageRenderers.get('pi-exts:bg-finished')!
    const items = [
      { status: 'completed' as const, summary: 'a1 · Build · completed · 3s', file: '/tmp/a1.log' },
      { status: 'failed' as const, summary: 'f1 · Test 1 · failed (exit 1) · 2s', file: '/tmp/f1.log' },
      { status: 'failed' as const, summary: 'f2 · Test 2 · failed (exit 1) · 2s', file: '/tmp/f2.log' },
      { status: 'failed' as const, summary: 'f3 · Test 3 · failed (exit 1) · 2s', file: '/tmp/f3.log' },
      { status: 'failed' as const, summary: 'f4 · Test 4 · failed (exit 1) · 2s', file: '/tmp/f4.log' },
      { status: 'stopped' as const, summary: 's1 · Server · stopped · 10s', file: '/tmp/s1.log' },
    ]
    const render = (details: unknown, expanded: boolean, width = 80) =>
      renderFinished({ details } as Parameters<MessageRenderer<unknown>>[0], { expanded, outputPad: 1, keyText: String, keyHint: String }, styledTheme)!.render(
        width,
      )

    const collapsed = render(items, false, 80)
    const collapsedPlain = collapsed.map(stripTerminalSequences)
    expect(collapsed[1].startsWith(BG_ANSI.toolErrorBg)).toBe(true)
    expect(collapsedPlain[1]).toContain('▎')
    expect(collapsedPlain[1]).toContain('6 bg tasks')
    expect(collapsedPlain[1]).toContain('4 failed')
    expect(collapsedPlain[1]).toContain('1 done')
    expect(collapsedPlain[1]).toContain('1 stopped')
    expect(collapsedPlain.join('\n')).toContain('f1 · Test 1')
    expect(collapsedPlain.join('\n')).toContain('+1 more failed')
    expect(collapsedPlain.join('\n')).not.toContain('/tmp/a1.log')
    expect(collapsedPlain.every((row) => visibleWidth(row) <= 80)).toBe(true)

    const expanded = render(items, true, 80)
    const expandedPlain = expanded.map(stripTerminalSequences)
    expect(expanded[1].startsWith(BG_ANSI.toolErrorBg)).toBe(true)
    expect(expanded[2].startsWith(BG_ANSI.customMessageBg)).toBe(true)
    expect(expandedPlain.join('\n')).toContain('a1 · Build')
    expect(expandedPlain.join('\n')).toContain('/tmp/a1.log')
    expect(expandedPlain.join('\n')).toContain('/tmp/f4.log')
    expect(expandedPlain.every((row) => visibleWidth(row) <= 80)).toBe(true)

    const longFile = `/tmp/${'nested/'.repeat(12)}failed.log`
    const longSummary = `test · ${'构建'.repeat(18)} · failed (exit 37) · 42s`
    const longItems = [{ status: 'failed', summary: longSummary, file: longFile }, items[0]]
    for (const width of [1, 8, 40, 80, 120]) {
      const rows = render(longItems, true, width)
      expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true)
      if (width < 40) continue
      const drawer = rows.slice(2).map(stripTerminalSequences)
      expect(drawer.every((row) => row.startsWith('│'))).toBe(true)
      const text = drawer.map((row) => row.slice(1).trim()).join('')
      expect(text).toContain(longFile)
      expect(text.replaceAll(' ', '')).toContain(longSummary.replaceAll(' ', ''))
    }

    const allOk = render(items.slice(0, 1).concat([{ status: 'completed', summary: 'a2 · Lint · completed · 1s', file: '/tmp/a2.log' }]), false, 60)
    expect(allOk[1].startsWith(BG_ANSI.selectedBg)).toBe(true)
    expect(allOk.map(stripTerminalSequences)[1]).toContain('2 bg tasks')

    const legacy = render({ status: 'completed', summary: 'old · Legacy · completed · 1s', file: '/tmp/old.log' }, true, 80)
    expect(legacy.map((row) => stripTerminalSequences(row).trimEnd()).join('\n')).toBe('✓ old · Legacy · completed · 1s\n/tmp/old.log')
  })

  it('重载时关闭旧进程，不把旧通知送到新会话', async () => {
    const { execute, close, start, sendMessage } = setup()
    await execute({ action: 'run', command: longCommand })
    await close()
    await start()
    expect(await execute({ action: 'status' })).toBe('No background tasks.')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('非持久的 print 与 json 模式仅移除 bg 工具', () => {
    for (const mode of ['print', 'json'] as const) {
      expect(setup(mode).setActiveTools).toHaveBeenCalledWith(['read'])
    }
  })
})
