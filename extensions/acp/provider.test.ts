import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai'
import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { KeybindingsManager, type TUI, TUI_KEYBINDINGS } from '@earendil-works/pi-tui'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AskUserQuestionnaire, QuestionnaireResult } from '../ask-user/questionnaire'
import { BINDING_ENTRY, findBinding } from './bindings'
import { discover, modelEntries, readCatalog, writeCatalog } from './catalog'
import type { AgentConfig } from './config'
import { commandHash } from './config'
import { createProvider } from './provider'

const model = { id: 'fake', provider: 'acp', api: 'acp-stdio' } as Model<'acp-stdio'>
const fixture = fileURLToPath(new URL('./fixtures/fake-agent.mjs', import.meta.url))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

function setup(overrides: Partial<AgentConfig> = {}, flags: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const agent: AgentConfig = {
    id: 'fake',
    command: process.execPath,
    args: [fixture],
    autoApproveTools: false,
    timeoutMs: 3500,
    ...overrides,
    env: { FAKE_ACP_DIR: cwd, ...flags },
  }
  const session = SessionManager.create(cwd, cwd)
  // Pi 在首条 assistant 消息落盘前不会创建 JSONL；模拟一个已写盘的会话
  session.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'seed' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: 'stop',
    timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  })
  const select = vi.fn(
    async (_title: string, _labels: string[], _options?: { signal?: AbortSignal; blockedKind?: string }): Promise<string | undefined> => undefined,
  )
  let dialog: AskUserQuestionnaire
  type Factory = (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (value: QuestionnaireResult) => void) => AskUserQuestionnaire
  const custom = vi.fn((factory: Factory, _options?: { blocked?: { kind: string; message: string } }) =>
    new Promise<QuestionnaireResult>((resolve) => {
      const tui = { requestRender() {}, terminal: { rows: 40 } } as unknown as TUI
      const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as Theme
      const kb = new KeybindingsManager({ ...TUI_KEYBINDINGS, 'app.clipboard.pasteImage': { defaultKeys: 'ctrl+v', description: 'Paste' } })
      dialog = factory(tui, theme, kb, resolve)
      dialog.focused = true
    })
  )
  const ctx = { mode: 'print', hasUI: false, cwd, sessionManager: session, ui: { select, custom } } as unknown as ExtensionContext
  const warn = vi.fn()
  const event = vi.fn()
  const create = () => {
    const provider = createProvider([agent], {
      context: () => ctx,
      input: (_options, transcript) => transcript.messages.findLast((message) => message.role === 'user')?.content,
      lookup: (ctx, route) => findBinding(ctx.sessionManager, route),
      save: (ctx, binding) => (ctx.sessionManager as SessionManager).appendCustomEntry(BINDING_ENTRY, binding),
      warn,
      event,
    })
    cleanups.push(provider.reset)
    return provider
  }
  const log = (method: string): Record<string, any>[] => {
    try {
      return readFileSync(join(cwd, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        .filter((entry) => entry.method === method).map((entry) => entry.params)
    }
    catch {
      return []
    }
  }
  cleanups.push(async () => rmSync(cwd, { recursive: true, force: true }))
  return { agent, ctx, session, select, create, cwd, warn, event, log, custom, dialog: () => dialog }
}

function prompt(provider: ReturnType<typeof createProvider>, text: string, options?: SimpleStreamOptions, extras = false) {
  return provider.stream(
    extras ? { ...model, id: 'fake/other/model' } : model,
    normalizeContext({
      messages: [{
        role: 'user',
        timestamp: Date.now(),
        content: extras ? [{ type: 'text', text }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] : text,
      }],
    }),
    options,
  )
}

describe('ACP stdio', () => {
  it('将 usage_update 与 PromptResponse.usage 回填到 AssistantMessage 和模型窗口', async () => {
    const f = setup()
    const targetModel = { ...model, contextWindow: 128000 }
    const result = await f.create().stream(
      targetModel,
      normalizeContext({ messages: [{ role: 'user', timestamp: Date.now(), content: 'usage' }] }),
    ).result()
    expect(result.stopReason).toBe('stop')
    expect(targetModel.contextWindow).toBe(1048576)
    expect(result.usage).toEqual({
      input: 17971,
      output: 26,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 17997,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.12 },
    })
    expect(f.event.mock.calls.map(([data]) => data.update)).toContainEqual({
      sessionUpdate: 'usage_update',
      used: 17997,
      size: 1048576,
      cost: { amount: 0.12, currency: 'USD' },
    })
  })

  it('握手发现分组选项，离线读取缓存，并把模型、思考级别、图片和路径传给后端', async () => {
    const f = setup()
    vi.stubEnv('PI_CODING_AGENT_DIR', f.cwd)
    const catalog = await discover(f.agent, f.cwd, AbortSignal.timeout(4500))
    expect(f.log('close')).toEqual([{ sessionId: expect.any(String) }])
    writeCatalog(f.agent, f.cwd, catalog)
    const entries = modelEntries(f.agent, readCatalog(f.agent, f.cwd))
    expect(entries.map((entry) => entry.id)).toEqual(['fake/base', 'fake/other/model'])
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'fake/other/model', reasoning: true, thinkingLevelMap: expect.objectContaining({ low: 'low', high: 'high' }) }),
    ]))
    const stream = prompt(f.create(), 'Look at /tmp/local.png', { reasoning: 'high' }, true)
    const kinds = []
    for await (const event of stream) kinds.push(event.type)
    expect(kinds).toEqual(['start', 'thinking_start', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'done'])
    expect(f.log('initialize')[0]?.protocolVersion).toBe(1)
    expect(f.log('set')).toMatchObject([{ configId: 'engine', value: 'other/model' }, { configId: 'effort', value: 'high' }])
    expect(f.log('prompt')[0]?.prompt).toEqual([{ type: 'text', text: 'Look at /tmp/local.png' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }])
  })

  it.each(['accept', 'decline', 'escape', 'print', 'wrong', 'abort'] as const)('桥接标准表单问答：%s', async (mode) => {
    const f = setup({ autoApproveTools: true })
    if (mode !== 'print') Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const ctrl = new AbortController()
    const result = prompt(f.create(), mode === 'wrong' ? 'elicit-wrong' : 'elicit', { signal: ctrl.signal })
    if (mode !== 'print' && mode !== 'wrong') {
      await vi.waitFor(() => expect(f.custom).toHaveBeenCalledOnce())
      if (mode === 'abort') ctrl.abort()
      else if (mode === 'escape') f.dialog().handleInput('\x1b')
      else {
        const question = f.dialog().render(90).join('\n')
        expect(question).toContain('fake · Choose a color')
        expect(question).toContain('→ Blue')
        expect(question).not.toContain('1. Blue')
        f.dialog().handleInput('\r')
        expect(f.dialog().render(90).join('\n')).toContain('Review answers')
        if (mode === 'decline') {
          f.dialog().handleInput('\x1b[B')
          f.dialog().handleInput('\x1b[B')
        }
        f.dialog().handleInput('\r')
      }
    }
    expect((await result.result()).stopReason).toBe(mode === 'abort' ? 'aborted' : 'stop')
    expect(f.log('initialize')[0]?.clientCapabilities?.elicitation).toEqual(mode === 'print' ? undefined : { form: {} })
    await vi.waitFor(() =>
      expect(f.log('elicitation')).toEqual([
        mode === 'accept'
          ? { action: 'accept', content: { color: 'b' } }
          : mode === 'print'
          ? { code: -32602 }
          : { action: mode === 'decline' ? 'decline' : 'cancel' },
      ])
    )
    if (mode === 'print' || mode === 'wrong') expect(f.custom).not.toHaveBeenCalled()
    expect(f.select).not.toHaveBeenCalled()
  })

  it('未探测与后端没有公布模型时仍可使用后端默认模型，并区分两种状态', async () => {
    const f = setup({}, { FAKE_NO_MODELS: '1' })
    expect(modelEntries(f.agent)).toMatchObject([{ id: 'fake', name: 'fake · Backend default (catalog unavailable)' }])
    const catalog = await discover(f.agent, f.cwd, AbortSignal.timeout(4500))
    expect(catalog.models).toEqual([])
    expect(modelEntries(f.agent, catalog)).toMatchObject([{ id: 'fake', name: 'fake · Backend default' }])
    expect((await prompt(f.create(), 'default only').result()).stopReason).toBe('stop')
    expect(f.log('set')).toHaveLength(0)
    expect(f.log('legacy-set')).toHaveLength(0)
  })

  it('新版 SDK 保留旧模型目录，并通过 session/set_model 切换模型', async () => {
    const f = setup({}, { FAKE_LEGACY: '1' })
    const catalog = await discover(f.agent, f.cwd, AbortSignal.timeout(4500))
    expect(catalog.models).toContainEqual({ id: 'other/model', name: 'Other' })
    expect((await prompt(f.create(), 'legacy', undefined, true).result()).stopReason).toBe('stop')
    expect(f.log('legacy-set')).toEqual([{ modelId: 'other/model', sessionId: f.log('prompt')[0]?.sessionId }])
  })

  it('表单预填有效默认值，子界面的 Esc 返回审阅并保留已选答案', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const result = prompt(f.create(), 'elicit-defaults')
    await vi.waitFor(() => expect(f.custom).toHaveBeenCalledOnce())
    const dialog = f.dialog()
    dialog.handleInput('\r') // Blue，进入 name
    expect(dialog.render(90).join('\n')).toContain('Alice')
    dialog.handleInput('\r') // 保留 Alice
    dialog.handleInput('\r') // 保留 No
    dialog.handleInput('\x1b[1;3B') // 略过非法数值默认值
    dialog.handleInput('\r') // 保留多选默认值
    const review = dialog.render(90).join('\n')
    expect(review).toContain('Blue')
    expect(review).toContain('count: (omitted)')
    dialog.handleInput('\x1b[B') // 审阅中打开 color
    dialog.handleInput('\r')
    dialog.handleInput('\x1b[B') // 改为 Green，但 Esc 不确认
    dialog.handleInput('\x1b')
    expect(dialog.render(90).join('\n')).toContain('Blue')
    dialog.handleInput('\x1b[B') // 再次打开该题，直接确认，应保留 Blue 而非被取消的 Green
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    expect((await result.result()).stopReason).toBe('stop')
    expect(f.select).not.toHaveBeenCalled()
    expect(f.log('elicitation')).toEqual([{ action: 'accept', content: { color: 'b', name: 'Alice', enabled: false, labels: ['x'] } }])
  })

  it('把 _other / __other 伴随字段并入对应选择题，在同一题里勾选并补充自定义答案', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const result = prompt(f.create(), 'elicit-other')
    await vi.waitFor(() => expect(f.custom).toHaveBeenCalledOnce())
    const dialog = f.dialog()
    const first = dialog.render(90).join('\n')
    expect(first).toContain('Question 1/2')
    expect(first).toContain('Custom answer (added to checked items)')
    expect(first).not.toContain('Optional free-form answer')
    dialog.handleInput('\t') // Red
    dialog.handleInput('\x1b[B')
    dialog.handleInput('\x1b[B')
    dialog.handleInput('\t') // Blue
    dialog.handleInput('purple')
    dialog.handleInput('\r')
    expect(dialog.render(90).join('\n')).toContain('Describe a custom size')
    dialog.handleInput('XXL') // 单选题的自定义文本替代选项
    dialog.handleInput('\r')
    const review = dialog.render(90).join('\n')
    expect(review).toContain('Red, Blue, purple')
    expect(review).toContain('XXL')
    dialog.handleInput('\r') // Submit
    await result.result()
    expect(f.log('elicitation')).toEqual([{ action: 'accept', content: { q1: ['1', '3'], q1_other: 'purple', q2__other: 'XXL' } }])
  })

  it('修改后切走的可选题必须明确确认或省略', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const result = prompt(f.create(), 'elicit-defaults')
    await vi.waitFor(() => expect(f.custom).toHaveBeenCalledOnce())
    const dialog = f.dialog()
    dialog.handleInput('\r') // color
    dialog.handleInput('x') // 改动带默认值的 name，但不提交
    dialog.handleInput('\x1b[1;3C') // Alt+→
    dialog.handleInput('\r') // enabled
    dialog.handleInput('\x1b[1;3B') // 省略 count
    dialog.handleInput('\r') // labels
    expect(dialog.render(90).join('\n')).toContain('Question 2/5')
    dialog.handleInput('\x1b[1;3B') // 明确省略 name
    dialog.handleInput('\r')
    dialog.handleInput('\x1b[1;3B')
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    await result.result()
    expect(f.log('elicitation')).toEqual([{ action: 'accept', content: { color: 'b', enabled: false, labels: ['x'] } }])
  })

  it('无需填写必填字段即可拒答整张表单', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const result = prompt(f.create(), 'elicit-defaults')
    await vi.waitFor(() => expect(f.custom).toHaveBeenCalledOnce())
    f.dialog().handleInput('\x1bd')
    await result.result()
    expect(f.log('elicitation')).toEqual([{ action: 'decline' }])
  })

  it('不可回答的空枚举不会挂起逐题问卷', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    f.select.mockImplementationOnce(async (_title, labels) => labels[0])
    await prompt(f.create(), 'elicit-empty').result()
    expect(f.custom).not.toHaveBeenCalled()
    expect(f.log('elicitation')).toEqual([{ action: 'decline' }])
  })

  it('拒绝会舍入的整数，发送原值可安全表示的整数', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const result = prompt(f.create(), 'elicit-integer')
    await vi.waitFor(() => expect(f.custom).toHaveBeenCalledOnce())
    const dialog = f.dialog()
    dialog.handleInput('\x1b[200~9007199254740993\x1b[201~')
    dialog.handleInput('\r')
    expect(dialog.render(90).join('\n')).toContain('Invalid answer')
    dialog.handleInput('\x7f')
    dialog.handleInput('1')
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    await result.result()
    expect(f.log('elicitation')).toEqual([{ action: 'accept', content: { value: 9007199254740991 } }])
  })

  it('未宣告的 URL 问答返回 invalidParams，不弹窗', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    expect((await prompt(f.create(), 'elicit-url').result()).stopReason).toBe('stop')
    expect(f.log('elicitation')).toEqual([{ code: -32602 }])
    expect(f.select).not.toHaveBeenCalled()
  })

  it('后端用标准请求取消通知关闭正在等待的问答弹窗', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    expect((await prompt(f.create(), 'elicit-peer-cancel').result()).stopReason).toBe('stop')
    expect(f.custom).toHaveBeenCalledOnce()
    expect(f.custom.mock.calls[0]?.[1]).toEqual({ blocked: { kind: 'question', message: expect.stringContaining('fake ·') } })
    expect(f.select).not.toHaveBeenCalled()
    expect(f.log('elicitation')).toEqual([{ action: 'cancel' }])
  })

  it('仅当 live 握手不支持图片时降级', async () => {
    const f = setup({}, { FAKE_NO_IMAGE: '1' })
    expect((await prompt(f.create(), '/tmp/example.png', undefined, true).result()).stopReason).toBe('stop')
    expect(f.log('prompt')[0]?.prompt).toEqual([{ type: 'text', text: '/tmp/example.png' }, { type: 'text', text: expect.stringContaining('omitted') }])
  })

  it.each(
    [
      'automatic',
      'allow_once',
      'allow_always',
      'missing',
      'no-allow-tui',
      'no-allow-print',
      'once-no-upgrade',
      'interactive',
      'cancelled',
      'noninteractive',
    ] as const,
  )(
    '处理审批与工具事件：%s',
    async (mode) => {
      const noAllow = mode === 'no-allow-tui' || mode === 'no-allow-print'
      const autoApproveTools = noAllow || mode === 'missing' || mode === 'allow_always'
        ? 'allow_always'
        : mode === 'once-no-upgrade' || mode === 'allow_once'
        ? 'allow_once'
        : mode === 'automatic'
      const f = setup({ autoApproveTools }, {
        ...((noAllow || mode === 'missing') && { FAKE_NO_ALLOW_ALWAYS: '1' }),
        ...((noAllow || mode === 'once-no-upgrade') && { FAKE_NO_ALLOW_ONCE: '1' }),
      })
      if (mode === 'interactive' || mode === 'cancelled' || mode === 'no-allow-tui') Object.assign(f.ctx, { mode: 'tui', hasUI: true })
      if (mode === 'interactive' || mode === 'no-allow-tui') f.select.mockImplementation(async (_title, labels) => labels.at(-1))
      const result = await prompt(f.create(), 'permission').result()
      const expected = {
        automatic: 'once',
        allow_once: 'once',
        allow_always: 'forever',
        missing: 'once',
        'no-allow-tui': 'reject',
        'no-allow-print': undefined,
        'once-no-upgrade': undefined,
        interactive: 'reject',
        cancelled: undefined,
        noninteractive: undefined,
      }[mode]
      expect(f.log('approval')).toEqual([{ outcome: expected ? { outcome: 'selected', optionId: expected } : { outcome: 'cancelled' } }])
      expect(f.select).toHaveBeenCalledTimes(f.ctx.hasUI ? 1 : 0)
      expect(result.content).toContainEqual({ type: 'text', text: 'reply:permission:' })
      expect(result.content).not.toContainEqual({ type: 'text', text: expect.stringContaining('Fake tool') })
      expect(result.content.some((block) => block.type === 'toolCall')).toBe(false)
      expect(f.event.mock.calls.map(([data]) => data.update.sessionUpdate)).toContain('tool_call_update')
    },
  )

  it('审批期间中断会关闭选择框，并向后端返回 cancelled', async () => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    let finish!: (choice: string) => void
    f.select.mockImplementation(() =>
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const ctrl = new AbortController()
    const current = prompt(f.create(), 'permission', { signal: ctrl.signal })
    await vi.waitFor(() => expect(f.select).toHaveBeenCalledOnce())
    ctrl.abort()
    finish('2. Allow this time')
    expect((await current.result()).stopReason).toBe('aborted')
    expect(f.select.mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
    expect(f.select.mock.calls[0]?.[2]?.blockedKind).toBe('permission')
    expect(f.log('approval')).toEqual([{ outcome: { outcome: 'cancelled' } }])
  })

  it('Ctrl+C 发送 cancel、拒绝重叠请求、隔离迟到帧和后续会话', async () => {
    const f = setup()
    const provider = f.create()
    const ctrl = new AbortController()
    const held = prompt(provider, 'hold', { signal: ctrl.signal })
    await vi.waitFor(() => expect(f.log('prompt')).toHaveLength(1))
    expect((await prompt(provider, 'overlap').result()).errorMessage).toContain('already active')
    ctrl.abort()
    const interrupted = await held.result()
    expect(interrupted.stopReason).toBe('aborted')
    expect(interrupted.content).not.toContainEqual({ type: 'text', text: 'late frame' })
    expect(f.log('cancel')).toEqual([{ sessionId: f.log('prompt')[0]?.sessionId }])
    expect((await prompt(provider, 'next').result()).stopReason).toBe('stop')
    expect(f.log('prompt')[1]?.sessionId).not.toBe(f.log('prompt')[0]?.sessionId)
    expect(f.log('resume')).toHaveLength(0)
  })

  it.each(['respond-to-cancel', 'finish-after-cancel'])('中断后收到终态仍保留会话：%s', async (input) => {
    const f = setup()
    const provider = f.create()
    await prompt(provider, 'saved').result()
    const ctrl = new AbortController()
    const held = prompt(provider, input, { signal: ctrl.signal })
    await vi.waitFor(() => expect(f.log('prompt')).toHaveLength(2))
    ctrl.abort()
    expect((await held.result()).stopReason).toBe('aborted')
    const next = await prompt(provider, 'restored').result()
    expect(next.content).toContainEqual({ type: 'text', text: 'reply:restored:saved' })
    expect(new Set(f.log('prompt').map((row) => row.sessionId)).size).toBe(1)
    expect(f.warn).not.toHaveBeenCalled()
  })

  it.each([{}, { FAKE_NO_RESUME: '1' }, { FAKE_RESUME_ERROR: '1' }] as Record<string, string>[])('重启恢复同 ID，load 回放不进入当前流：%j', async (flags) => {
    const f = setup({}, flags)
    const first = f.create()
    await prompt(first, 'saved').result()
    await first.reset()
    f.ctx.sessionManager = SessionManager.open(f.session.getSessionFile()!)
    const result = await prompt(f.create(), 'restored').result()
    expect(result.content).toContainEqual({ type: 'text', text: 'reply:restored:saved' })
    const [original, restored] = f.log('prompt')
    expect(restored?.sessionId).toBe(original?.sessionId)
    expect(f.log('resume')).toHaveLength(flags.FAKE_NO_RESUME ? 0 : 1)
    expect(f.log('load')).toHaveLength(flags.FAKE_NO_RESUME || flags.FAKE_RESUME_ERROR ? 1 : 0)
  })

  it('fork、分支回退和跨 cwd 均不接回原 ACP session', async () => {
    const f = setup()
    const first = f.create()
    await prompt(first, 'ancestor').result()
    const ancestor = f.session.getLeafId()!
    await prompt(first, 'descendant').result()
    await first.reset()
    const path = f.session.getSessionFile()!
    f.ctx.sessionManager = SessionManager.forkFrom(path, f.cwd, f.cwd)
    await prompt(f.create(), 'forked').result()
    f.ctx.sessionManager = f.session
    f.session.branch(ancestor)
    await prompt(f.create(), 'branched').result()
    f.ctx.cwd = tmpdir()
    await prompt(f.create(), 'moved').result()
    const ids = f.log('prompt').map((row) => row.sessionId)
    expect(ids[0]).toBe(ids[1])
    expect(new Set(ids).size).toBe(4)
    expect(f.log('resume')).toHaveLength(0)
  })

  it.each([true, false])('续接时由用户决定是否补发确认未派发的消息：%s', async (include) => {
    const f = setup()
    Object.assign(f.ctx, { mode: 'tui', hasUI: true })
    const provider = f.create()
    f.session.appendMessage(await prompt(provider, 'first').result())
    f.session.appendMessage({ role: 'user', timestamp: Date.now(), content: 'unsent constraint' })
    const failed = await prompt(provider, 'unsent constraint', {
      onPayload: () => {
        throw new Error('before dispatch')
      },
    }).result()
    expect(failed.stopReason).toBe('error')
    f.session.appendMessage(failed)
    expect(f.log('prompt')).toHaveLength(1)
    f.select.mockImplementationOnce(async (_title, labels) => labels[include ? 0 : 1])
    expect((await prompt(provider, 'current').result()).stopReason).toBe('stop')
    expect(f.select).toHaveBeenCalledWith(expect.stringContaining('earlier user message(s) were not sent'), expect.any(Array), expect.any(Object))
    const [original, resumed] = f.log('prompt')
    expect(resumed?.sessionId).toBe(original?.sessionId)
    expect(resumed?.prompt.map((item: { text: string }) => item.text).join('')).toBe(include ? 'unsent constraint\n\ncurrent' : 'current')
  })

  it('其他 provider 产生新回复后，不会接回缺少中间轮次的 ACP 会话', async () => {
    const f = setup()
    const provider = f.create()
    const first = await prompt(provider, 'before').result()
    f.session.appendMessage(first)
    f.session.appendMessage({ ...first, provider: 'elsewhere', model: 'different' })
    const second = await prompt(provider, 'after').result()
    expect(second.content).toContainEqual({ type: 'text', text: 'reply:after:' })
    expect(new Set(f.log('prompt').map((row) => row.sessionId)).size).toBe(2)
    expect(f.warn).toHaveBeenCalledWith(f.ctx, expect.stringContaining('context for fake was reset'))
  })

  it('恢复失败明确提示，再创建新会话', async () => {
    const f = setup({}, { FAKE_RESUME_ERROR: '1', FAKE_LOAD_ERROR: '1' })
    const first = f.create()
    await prompt(first, 'old').result()
    await first.reset()
    expect((await prompt(f.create(), 'new').result()).stopReason).toBe('stop')
    expect(f.warn).toHaveBeenCalledWith(f.ctx, expect.stringContaining('starting a new session'))
    expect(f.log('prompt')[1]?.sessionId).not.toBe(f.log('prompt')[0]?.sessionId)
  })

  it('认证失败给出可操作提示，显式 authMethod 时调用协议认证', async () => {
    const denied = setup({}, { FAKE_AUTH: '1' })
    expect((await prompt(denied.create(), 'auth').result()).errorMessage).toContain('configure authMethod (fake-login)')
    expect(denied.log('prompt')).toHaveLength(0)
    const allowed = setup({ authMethod: 'fake-login' }, { FAKE_AUTH: '1' })
    expect((await prompt(allowed.create(), 'auth').result()).stopReason).toBe('stop')
    expect(allowed.log('authenticate')).toEqual([{ methodId: 'fake-login' }])
  })

  it.skipIf(process.platform === 'win32')('主进程崩溃后清理忽略 SIGTERM 的后代，且不自动重放 prompt', async () => {
    const f = setup()
    const provider = f.create()
    expect((await prompt(provider, 'crash').result()).errorMessage).toContain('fresh backend context')
    const pid = f.log('helper')[0]?.pid as number
    expect(pid).toBeGreaterThan(0)
    cleanups.push(async () => {
      try {
        process.kill(pid, 'SIGKILL')
      }
      catch { /* 已退出 */ }
    })
    await vi.waitFor(() => {
      let status = ''
      try {
        status = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
      }
      catch { /* 已被回收 */ }
      expect(status === '' || status.startsWith('Z')).toBe(true)
    })
    expect(f.log('prompt')).toHaveLength(1)
    expect((await prompt(provider, 'recovered').result()).stopReason).toBe('stop')
    expect(f.log('prompt')[1]?.sessionId).not.toBe(f.log('prompt')[0]?.sessionId)
  })
})

describe('ACP 插话转发', () => {
  const textOf = (message: { content: { type: string; text?: string }[] }) =>
    message.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('')
  const waitForChunk = (f: ReturnType<typeof setup>, text: string) =>
    vi.waitFor(() => expect(f.event.mock.calls.some(([data]) => data.update.content?.text === text)).toBe(true))

  it.each([
    ['再发 session/prompt（Antigravity）', { FAKE_AGENT_NAME: 'Antigravity ACP Server' }, 'prompt'],
    ['_session/steering 扩展', { FAKE_STEERING: '1' }, 'steering'],
  ])('%s：插话立即送达后端，Pi 投递该消息时接管剩余回复而不重复派发', async (_name, flags, method) => {
    const f = setup({}, flags)
    const provider = f.create()
    const first = prompt(provider, 'steer-wait')
    await waitForChunk(f, 'part1')

    expect(await provider.steer('also blue')).toBe(true)
    const head = await first.result()
    expect(head.stopReason).toBe('stop')
    expect(textOf(head)).toBe('part1')

    // Pi 在上一段回复结束后投递排队的插话消息
    const tail = await prompt(provider, 'also blue').result()
    expect(tail.stopReason).toBe('stop')
    expect(textOf(tail)).toBe('part2:also blue')
    expect(f.log('prompt')).toHaveLength(method === 'prompt' ? 2 : 1)
    if (method === 'steering') expect(f.log('steering')[0]?.prompt).toEqual([{ type: 'text', text: 'also blue' }])
    // 后端回合结束后才提交绑定，下一轮仍接回同一会话
    expect(findBinding(f.session, { agentId: 'fake', cwd: f.cwd, commandHash: commandHash(f.agent) })?.sessionId).toBe(f.log('prompt')[0]?.sessionId)
  })

  it('后端不支持插话时交回 Pi 排队', async () => {
    const f = setup()
    const provider = f.create()
    const first = prompt(provider, 'hold')
    await waitForChunk(f, 'late frame')
    expect(await provider.steer('later')).toBe(false)
    expect((await first.result()).stopReason).toBe('stop')
  })

  it('插话后 Pi 没有接管时取消后端回合', async () => {
    const f = setup({}, { FAKE_AGENT_NAME: 'Antigravity ACP Server' })
    const provider = f.create()
    const first = prompt(provider, 'steer-wait')
    await waitForChunk(f, 'part1')
    expect(await provider.steer('never delivered')).toBe(true)
    await first.result()
    provider.settle()
    await vi.waitFor(() => expect(f.log('cancel')).toHaveLength(1))
  })
})

describe('RPC 模式表单', () => {
  it('公布表单能力，并用逐题对话框回答合并了伴随字段的表单', async () => {
    const f = setup()
    const replies = ['[ ] Red', '[ ] Blue', 'Other (type your own answer)', 'Other (type your own answer)']
    f.select.mockImplementation(async (_title, labels) => {
      const reply = replies.shift()!
      return labels.find((label) => label.startsWith(reply))
    })
    const inputs = ['purple', 'XXL']
    const input = vi.fn(async () => inputs.shift())
    Object.assign(f.ctx, { mode: 'rpc', hasUI: true })
    Object.assign(f.ctx.ui, { input })

    expect((await prompt(f.create(), 'elicit-other').result()).stopReason).toBe('stop')
    expect(f.log('initialize')[0]?.clientCapabilities?.elicitation).toEqual({ form: {} })
    expect(f.custom).not.toHaveBeenCalled()
    expect(f.select.mock.calls[0]![0]).toBe('fake · Choose a color\n(1/2) Which colors do you like?')
    // 可选题提供跳过
    expect(f.select.mock.calls[0]![1]).toContain('Skip (leave unanswered)')
    expect(f.log('elicitation')).toEqual([{ action: 'accept', content: { q1: ['1', '3'], q1_other: 'purple', q2__other: 'XXL' } }])
  })
})
