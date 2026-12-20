import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext, KeybindingsManager, Theme } from '@earendil-works/pi-coding-agent'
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

const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as Theme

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
  const api = {
    getSettings: () => ({ shellCommandPrefix: 'export BG_TEST_LABEL=project' }),
    getActiveTools: () => ['bg', 'read'],
    setActiveTools,
    registerCommand: commands.set.bind(commands),
    registerTool: (tool: ReturnType<typeof createBgTool>) => tools.push(tool),
    registerMessageRenderer: vi.fn(),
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
    expect(ui.setStatus).toHaveBeenLastCalledWith('bg', 'bg · 1 failed')
    expect(emit).toHaveBeenLastCalledWith('statusline:status-tone', { key: 'bg', tone: 'error', target: '1 failed' })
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
    const { command, execute, ui, sendMessage, agent } = setup()
    await command(`printf 'a b' | tr a-z A-Z`)
    const id = ui.notify.mock.calls[0][0].split(' ')[1]
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', 'bg · 1 done'))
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
    expect(sendMessage.mock.calls.map(([message]) => message.customType)).toEqual(['pi-exts:bg-check', 'pi-exts:bg-finished'])
    await expect(execute({ action: 'update', id, autoCheck: true })).rejects.toThrow('not running')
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
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', 'bg · 1 done'))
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
    await vi.waitFor(() => expect(ui.setStatus).toHaveBeenLastCalledWith('bg', 'bg · 1 done'))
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
