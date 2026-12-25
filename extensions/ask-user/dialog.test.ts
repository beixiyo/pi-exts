/** 真实组件及工具接线回归：折行、显式空选、回退修改、取消/中止与异步粘贴 */
import type { ExtensionToolContext, Theme } from '@earendil-works/pi-coding-agent'
import type { AutocompleteProvider, TUI } from '@earendil-works/pi-tui'
import { CURSOR_MARKER, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from '@earendil-works/pi-tui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readClipboardText, saveClipboardImageToTemp } from '../../lib/clipboard'
import { AskUserSelectComponent, type OneQuestion } from './dialog'
import { editInExternalEditor } from './external-editor'
import { AskUserQuestionnaire, type QuestionnaireResult } from './questionnaire'
import { askUserTool } from './tool'

vi.mock('../../lib/clipboard', () => ({ readClipboardText: vi.fn(), saveClipboardImageToTemp: vi.fn() }))
vi.mock('./external-editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./external-editor')>()
  return { ...actual, editInExternalEditor: vi.fn() }
})

// 只替换终端宿主与着色；编辑器、按键解析、问卷及工具 execute 都使用生产代码
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme
const kb = new KeybindingsManager({
  ...TUI_KEYBINDINGS,
  'app.clipboard.pasteImage': { defaultKeys: 'ctrl+v', description: 'Paste clipboard' },
  'app.editor.external': { defaultKeys: 'ctrl+g', description: 'Open external editor' },
})
const left = '\x1b[D'
const down = '\x1b[B'
const prev = '\x1b[1;3D'
const next = '\x1b[1;3C'
const ctrlG = '\x07'

const opts = (...labels: string[]) => labels.map((label) => ({ label }))
const custom = (text: string) => ({ selected: [], custom: text })
const picked = (...selected: number[]) => ({ selected })

function host() {
  return {
    terminal: { rows: 40 },
    requestRender: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
  } as unknown as TUI & { requestRender: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }
}

function single(
  question: OneQuestion,
  extra?: { autocompleteProvider?: AutocompleteProvider; externalEditorCommand?: string; cwd?: string },
) {
  const tui = host()
  const done = vi.fn()
  const cancel = vi.fn()
  const onChange = vi.fn()
  const dialog = new AskUserSelectComponent({
    tui,
    theme,
    kb,
    question,
    ...extra,
    onSubmit: done,
    onCancel: cancel,
    onChange,
  })
  dialog.focused = true
  return { dialog, tui, done, cancel, onChange }
}

function questionnaire(
  questions: OneQuestion[],
  signal?: AbortSignal,
  extra?: { autocompleteProvider?: AutocompleteProvider; externalEditorCommand?: string; cwd?: string },
) {
  const tui = host()
  const done = vi.fn<(result: QuestionnaireResult) => void>()
  const dialog = new AskUserQuestionnaire({ tui, theme, kb, questions, done, signal, ...extra })
  dialog.focused = true
  return { dialog, tui, done }
}

/** 构造同时支持 @ 文件、$ skill、行首 / 与句中 / 的补全提供者 */
function createCompletionProvider(): AutocompleteProvider {
  return {
    triggerCharacters: ['@', '$'],
    async getSuggestions(lines, cursorLine, cursorCol) {
      const before = (lines[cursorLine] ?? '').slice(0, cursorCol)
      const atMatch = /(?:^|\s)(@\S*)$/.exec(before)
      if (atMatch) {
        const prefix = atMatch[1]!
        const query = prefix.slice(1)
        const files = ['src/alpha.ts', 'src/beta.ts'].filter((file) => file.includes(query))
        return files.length ? { items: files.map((file) => ({ value: `@${file}`, label: file })), prefix } : null
      }
      const cmdMatch = /(?:^|\s)([$/]\S*)$/.exec(before)
      if (cmdMatch) {
        const prefix = cmdMatch[1]!
        const query = prefix.slice(1)
        const commands = ['skill:vue', 'skill:react'].filter((name) => name.includes(query))
        return commands.length ? { items: commands.map((name) => ({ value: name, label: name })), prefix } : null
      }
      return null
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const line = lines[cursorLine] ?? ''
      const beforePrefix = line.slice(0, cursorCol - prefix.length)
      const afterCursor = line.slice(cursorCol)
      const inserted = prefix.startsWith('@') ? `${item.value} ` : `/${item.value} `
      const nextLines = [...lines]
      nextLines[cursorLine] = `${beforePrefix}${inserted}${afterCursor}`
      return { lines: nextLines, cursorLine, cursorCol: beforePrefix.length + inserted.length }
    },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  setKeybindings(kb)
})

describe('single question', () => {
  it('只选预设项的多选框不显示也不接收自定义答案', () => {
    const { dialog, done } = single({ question: 'Choose', options: opts('Blue'), multiple: true, allowCustomAnswer: false })
    expect(dialog.render(80).join('\n')).not.toContain('Custom answer')
    dialog.handleInput('unlisted')
    dialog.handleInput('\r')
    expect(done).not.toHaveBeenCalled()
    dialog.handleInput('\t')
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledExactlyOnceWith(picked(0))
  })

  it('does not treat an unchecked multi-select Enter as cancellation', () => {
    const { dialog, done, cancel } = single({ question: 'Pick', options: opts('One', 'Two'), multiple: true })
    dialog.handleInput('\r')
    expect(done).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    dialog.handleInput('\t')
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(picked(0))
  })

  it('wraps long CJK/emoji text across widths without losing content or IME focus', () => {
    const { dialog, done } = single({ question: 'Pick' })
    const text = 'START 中文🙂 abcdefghijklmnopqrstuvwxyz END'
    dialog.handleInput(text)
    for (const width of [20, 30, 80]) {
      const lines = dialog.render(width)
      expect(lines.join('\n')).toContain('START')
      expect(lines.join('\n')).toContain('END')
      expect(lines.join('\n')).toContain(CURSOR_MARKER)
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true)
    }
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom(text))
  })

  it('preserves multiline editing, arrow cursor movement, and raw free input', () => {
    const { dialog, done } = single({ question: 'Explain' })
    dialog.handleInput('abc')
    dialog.handleInput('\n') // Ctrl+J
    dialog.handleInput('de')
    dialog.handleInput(left)
    dialog.handleInput('X')
    expect(done).not.toHaveBeenCalled()
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('abc\ndXe'))
    const empty = single({ question: 'Optional note' })
    empty.dialog.handleInput('\r')
    expect(empty.done).toHaveBeenCalledWith(custom(''))
  })

  it.each(['none', 'option', 'custom'])('keeps None exclusive when followed by %s', (action) => {
    const { dialog, done } = single({ question: 'Pick', options: opts('One', 'Two'), multiple: true })
    dialog.handleInput('\t') // One
    dialog.handleInput(down)
    dialog.handleInput(down)
    dialog.handleInput('\t') // None clears One
    if (action === 'option') {
      dialog.handleInput('\x1b[A')
      dialog.handleInput('\t') // Two clears None
    }
    if (action === 'custom') dialog.handleInput('Other') // custom clears None
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(action === 'none' ? picked() : action === 'option' ? picked(1) : custom('Other'))
  })

  it('expands large bracketed pastes on submission instead of returning a paste marker', () => {
    const { dialog, done } = single({ question: 'Explain' })
    const text = 'long pasted answer\n'.repeat(30).trim()
    dialog.handleInput(`\x1b[200~${text}\x1b[201~`)
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom(text))
  })
})

describe('question navigation and lifecycle', () => {
  it('keeps drafts when navigating and reconfirms edits instead of returning stale answers', () => {
    const { dialog, done } = questionnaire([{ question: 'First' }, { question: 'Second' }])
    dialog.handleInput('first')
    dialog.handleInput('\r')
    dialog.handleInput('second')
    dialog.handleInput(prev)
    dialog.handleInput(left)
    dialog.handleInput('X')
    dialog.handleInput(next)
    dialog.handleInput('\r') // First was edited, so return there for confirmation
    expect(done).not.toHaveBeenCalled()
    expect(dialog.render(80).join('\n')).toContain('Question 1/2')
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    expect(done.mock.calls[0]![0]).toMatchObject({
      status: 'completed',
      answers: [{ index: 0, answer: custom('firsXt') }, { index: 1, answer: custom('second') }],
    })
  })

  it('preserves checkbox state and custom drafts across Alt navigation', () => {
    const { dialog, done } = questionnaire([
      { question: 'Pick', options: opts('One', 'Two'), multiple: true },
      { question: 'End' },
    ])
    dialog.handleInput('\t')
    dialog.handleInput('Other')
    dialog.handleInput(next)
    dialog.handleInput(prev)
    dialog.handleInput(down)
    dialog.handleInput('\t')
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    expect(done.mock.calls[0]![0].answers[0]!.answer).toEqual({ selected: [0, 1], custom: 'Other' })
  })

  it('does not submit unanswered questions skipped with Alt+Right', () => {
    const { dialog, done } = questionnaire([{ question: 'First' }, { question: 'Last' }])
    dialog.handleInput(prev) // bounded at the first question
    dialog.handleInput(next)
    dialog.handleInput(next) // bounded at the last question
    dialog.handleInput('last')
    dialog.handleInput('\r')
    expect(done).not.toHaveBeenCalled()
    dialog.handleInput('first')
    dialog.handleInput('\r')
    dialog.handleInput('\r')
    expect(done.mock.calls[0]![0].answers.map((item) => item.answer)).toEqual([custom('first'), custom('last')])
  })

  it('cancels with only still-confirmed answers and their original question indexes', () => {
    const { dialog, done } = questionnaire([{ question: 'First' }, { question: 'Second' }, { question: 'Third' }])
    dialog.handleInput(next)
    dialog.handleInput('second')
    dialog.handleInput('\r')
    dialog.handleInput('\x1b')
    expect(done.mock.calls[0]![0]).toEqual({
      status: 'cancelled',
      currentIndex: 2,
      answers: [{ index: 1, question: 'Second', answer: custom('second') }],
    })
  })

  it('finishes once on abort and ignores subsequent input', () => {
    const controller = new AbortController()
    const { dialog, done } = questionnaire([{ question: 'First' }], controller.signal)
    controller.abort()
    dialog.handleInput('\r')
    dialog.dispose()
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'aborted', answers: [], currentIndex: 0 })
  })

  it('does not apply a late clipboard response after leaving and returning to a question', async () => {
    let resolve!: (value: string) => void
    vi.mocked(saveClipboardImageToTemp).mockReturnValue(
      new Promise<string>((r) => {
        resolve = r
      }),
    )
    const { dialog, done } = questionnaire([{ question: 'First' }, { question: 'Second' }])
    dialog.handleInput('\x16')
    dialog.handleInput(next)
    dialog.handleInput(prev)
    resolve('/tmp/image.png')
    await Promise.resolve()
    dialog.handleInput('first')
    dialog.handleInput('\r')
    dialog.handleInput('second')
    dialog.handleInput('\r')
    expect(done.mock.calls[0]![0].answers.map((item) => item.answer)).toEqual([custom('first'), custom('second')])
  })

  it('still supports clipboard text fallback and image paths in the active editor', async () => {
    vi.mocked(saveClipboardImageToTemp).mockResolvedValue(null)
    vi.mocked(readClipboardText).mockResolvedValue('clipboard\ntext')
    const { dialog, done } = single({ question: 'Explain' })
    dialog.handleInput('\x16')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('clipboard'))
    vi.mocked(saveClipboardImageToTemp).mockResolvedValue('/tmp/image.png')
    dialog.handleInput('\x16')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('/tmp/image.png'))
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('clipboard\ntext/tmp/image.png'))
  })
})

describe('tool integration', () => {
  it('returns an explicit None answer through the real custom UI callback', async () => {
    const custom = vi.fn((_factory: unknown) => {})
    const ctx = { hasUI: true, mode: 'tui', ui: { custom } } as unknown as ExtensionToolContext
    let capturedOptions: unknown
    // 使用真实 ui.custom 工厂，只模拟宿主负责的挂载、输入和完成回调
    ctx.ui.custom = async (factory, options) =>
      new Promise((resolve) => {
        capturedOptions = options
        const component = factory(host(), theme, kb as Parameters<typeof factory>[2], resolve) as AskUserQuestionnaire
        component.focused = true
        component.handleInput(down)
        component.handleInput('\t')
        component.handleInput('\r')
      })
    const result = await askUserTool.execute(
      'test',
      {
        questions: [{ question: 'Pick\nmore detail', options: ['One'], multiple: true }],
      },
      undefined,
      undefined,
      ctx,
    )
    expect(capturedOptions).toEqual({ blocked: { kind: 'question', message: 'Pick' } })
    expect(result.content).toEqual([{ type: 'text', text: 'The user answered 1 question:\n\nQ1: Pick\nmore detail\nA1: none of the above' }])
  })

  it('falls back to select/input dialogs in RPC and keeps chosen options apart from custom text', async () => {
    const custom = vi.fn()
    const replies = ['[ ] Red — warm', '[ ] Blue', 'Other (type your own answer)', 'M']
    const select = vi.fn(async (_title: string, labels: string[]) => {
      const reply = replies.shift()!
      return labels.find((label) => label.startsWith(reply)) ?? reply
    })
    const input = vi.fn(async () => '  purple | teal  ')
    const ctx = { hasUI: true, mode: 'rpc', ui: { custom, select, input } } as unknown as ExtensionToolContext
    const result = await askUserTool.execute(
      'test',
      {
        questions: [
          { question: 'Colors?', options: [{ label: 'Red', description: 'warm' }, 'Blue'], multiple: true },
          { question: 'Size?', options: ['S', 'M'] },
        ],
      },
      undefined,
      undefined,
      ctx,
    )
    expect(custom).not.toHaveBeenCalled()
    expect(select.mock.calls[0]).toEqual([
      '(1/2) Colors?',
      ['[ ] Red — warm', '[ ] Blue', 'Other (type your own answer)', 'None of the above'],
      { signal: undefined },
    ])
    // 勾选后重新展示勾选状态，并把 None 换成 Done
    expect(select.mock.calls[2]![1]).toEqual(['[x] Red — warm', '[x] Blue', 'Other (type your own answer)', 'Done'])
    expect(result.content).toEqual([{
      type: 'text',
      text: 'The user answered 2 questions:\n\nQ1: Colors?\nA1: selected ["Red", "Blue"]; custom "purple | teal"\n\nQ2: Size?\nA2: selected ["M"]',
    }])
  })

  it('reports confirmed answers when an RPC dialog is dismissed', async () => {
    const select = vi.fn(async () => undefined)
    const input = vi.fn(async () => '')
    const ctx = { hasUI: true, mode: 'rpc', ui: { select, input } } as unknown as ExtensionToolContext
    const result = await askUserTool.execute(
      'test',
      { questions: [{ question: 'Note?' }, { question: 'Pick', options: ['One'] }] },
      undefined,
      undefined,
      ctx,
    )
    expect(result).toMatchObject({ isError: true })
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('The user canceled at question 2 of 2. Confirmed answers:\n\nQ1: Note?\nA1: custom ""'),
    })
  })

  it('refuses hosts without dialog support', async () => {
    const ctx = { hasUI: false, mode: 'print', ui: {} } as unknown as ExtensionToolContext
    const result = await askUserTool.execute('test', { questions: [{ question: 'Pick' }] }, undefined, undefined, ctx)
    expect(result).toMatchObject({ isError: true })
  })

  it('renders option descriptions and returns duplicate labels by position', () => {
    const { dialog, done } = single({
      question: 'Pick',
      options: [{ label: 'Same', description: 'first trade-off' }, { label: 'Same' }],
      multiple: true,
    })
    expect(dialog.render(80).join('\n')).toContain('first trade-off')
    dialog.handleInput(down)
    dialog.handleInput('\t')
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(picked(1))
  })

  it('captures stacked session autocomplete providers with merged triggerCharacters once per ui context', async () => {
    const baseProvider = createCompletionProvider()
    baseProvider.triggerCharacters = ['@']
    const wrappers: ((current: AutocompleteProvider) => AutocompleteProvider)[] = [
      // 模拟宿主上先后叠加的扩展（如 $ 与 #），后置 wrapper 不声明 triggerCharacters，由宿主合并
      (current) => ({ ...current, triggerCharacters: ['$'] }),
      (current) => ({
        async getSuggestions(lines, cursorLine, cursorCol, options) {
          const before = (lines[cursorLine] ?? '').slice(0, cursorCol)
          if (/(?:^|\s)(#\S*)$/.test(before)) {
            const prefix = /(?:^|\s)(#\S*)$/.exec(before)![1]!
            return { items: [{ value: '#sym:Foo', label: 'Foo' }], prefix }
          }
          return current.getSuggestions(lines, cursorLine, cursorCol, options)
        },
        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
          if (prefix.startsWith('#')) {
            const line = lines[cursorLine] ?? ''
            const start = cursorCol - prefix.length
            const nextLines = [...lines]
            nextLines[cursorLine] = `${line.slice(0, start)}${item.value} ${line.slice(cursorCol)}`
            return { lines: nextLines, cursorLine, cursorCol: start + item.value.length + 1 }
          }
          return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix)
        },
      }),
    ]
    const rebuild = () => {
      let current: AutocompleteProvider = baseProvider
      const triggerCharacters: string[] = []
      for (const wrap of wrappers) {
        current = wrap(current)
        triggerCharacters.push(...(current.triggerCharacters ?? []))
      }
      if (triggerCharacters.length > 0) {
        current.triggerCharacters = [...new Set(triggerCharacters)]
      }
      return current
    }
    const addAutocompleteProvider = vi.fn((factory: (current: AutocompleteProvider) => AutocompleteProvider) => {
      wrappers.push(factory)
      rebuild()
    })
    const custom: ExtensionToolContext['ui']['custom'] = async (factory) =>
      new Promise((resolve, reject) => {
        const component = factory(host(), theme, kb as Parameters<typeof factory>[2], resolve) as AskUserQuestionnaire
        component.focused = true
        component.handleInput('$')
        component.handleInput('v')
        void vi.waitFor(() => expect(component.render(80).join('\n')).toContain('skill:vue'))
          .then(() => {
            component.handleInput('\t')
            component.handleInput('\r')
          })
          .catch(reject)
      })
    const ctx = {
      hasUI: true,
      mode: 'tui',
      cwd: process.cwd(),
      isProjectTrusted: () => false,
      ui: { custom, addAutocompleteProvider },
    } as unknown as ExtensionToolContext

    const first = await askUserTool.execute('test-1', { questions: [{ question: 'Skill?' }] }, undefined, undefined, ctx)
    const second = await askUserTool.execute('test-2', { questions: [{ question: 'Again?' }] }, undefined, undefined, ctx)

    expect(addAutocompleteProvider).toHaveBeenCalledTimes(1)
    expect(first.content).toEqual([{ type: 'text', text: 'The user answered 1 question:\n\nQ1: Skill?\nA1: custom "/skill:vue "' }])
    expect(second.content).toEqual([{ type: 'text', text: 'The user answered 1 question:\n\nQ1: Again?\nA1: custom "/skill:vue "' }])
  })
})

describe('external editor (Ctrl+G)', () => {
  it('suspends TUI, expands large paste into external editor, and writes edited text back', async () => {
    const pasted = 'line\n'.repeat(15).trim()
    vi.mocked(editInExternalEditor).mockResolvedValue({ status: 'complete', content: 'edited in nvim\nline 2' })
    const { dialog, tui, done } = single({ question: 'Explain', options: opts('Quick') }, { externalEditorCommand: 'nvim', cwd: '/tmp' })

    expect(dialog.render(100).join('\n')).toContain('^g editor')
    dialog.handleInput(`\x1b[200~${pasted}\x1b[201~`)
    dialog.handleInput(ctrlG)

    await vi.waitFor(() => expect(tui.start).toHaveBeenCalledOnce())
    expect(tui.stop).toHaveBeenCalledOnce()
    expect(editInExternalEditor).toHaveBeenCalledWith({ command: 'nvim', content: pasted, cwd: '/tmp' })
    expect(tui.requestRender).toHaveBeenCalledWith(true)
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('edited in nvim\nline 2'))
  })

  it('does not dirty draft or re-expand unchanged paste when external editor returns identical content', async () => {
    const pasted = 'line\n'.repeat(15)
    vi.mocked(editInExternalEditor).mockResolvedValue({ status: 'complete', content: pasted })
    const { dialog, tui, onChange, done } = single({ question: 'Explain' }, { externalEditorCommand: 'nvim' })

    dialog.handleInput(`\x1b[200~${pasted}\x1b[201~`)
    onChange.mockClear()
    dialog.handleInput(ctrlG)
    await vi.waitFor(() => expect(tui.start).toHaveBeenCalledOnce())
    expect(onChange).not.toHaveBeenCalled()

    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom(pasted))
  })

  it('shows warning and keeps draft when external editor fails', async () => {
    vi.mocked(editInExternalEditor).mockResolvedValue({ status: 'failed', message: 'Failed to launch external editor: nvim' })
    const { dialog, tui, done } = single({ question: 'Explain' }, { externalEditorCommand: 'nvim' })
    dialog.handleInput('draft')
    dialog.handleInput(ctrlG)

    await vi.waitFor(() => expect(tui.start).toHaveBeenCalledOnce())
    expect(dialog.render(100).join('\n')).toContain('Failed to launch external editor: nvim')
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('draft'))
  })

  it('invalidates in-flight clipboard paste and pending single-item completion when entering external editor', async () => {
    let resolvePaste!: (value: string) => void
    vi.mocked(saveClipboardImageToTemp).mockReturnValue(
      new Promise<string>((resolve) => {
        resolvePaste = resolve
      }),
    )
    let resolveSuggest: ((value: { items: { value: string; label: string }[]; prefix: string } | null) => void) | undefined
    let aborted = false
    const deferredProvider: AutocompleteProvider = {
      getSuggestions: (_lines, _line, _col, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve(null)
          }, { once: true })
          resolveSuggest = resolve
        }),
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        const line = lines[cursorLine] ?? ''
        const start = cursorCol - prefix.length
        const nextLines = [...lines]
        nextLines[cursorLine] = `${line.slice(0, start)}/${item.value} ${line.slice(cursorCol)}`
        return { lines: nextLines, cursorLine, cursorCol: start + item.value.length + 2 }
      },
    }
    let resolveEdit!: (value: { status: 'complete'; content: string }) => void
    vi.mocked(editInExternalEditor).mockReturnValue(
      new Promise((resolve) => {
        resolveEdit = resolve
      }),
    )

    const { dialog, tui, done } = single(
      { question: 'Explain' },
      { autocompleteProvider: deferredProvider, externalEditorCommand: 'nvim' },
    )
    for (const ch of 'use /v') dialog.handleInput(ch)
    dialog.handleInput('\t') // 发起待完成的单候选补全
    await vi.waitFor(() => expect(resolveSuggest).toBeTypeOf('function'))
    dialog.handleInput('\x16') // 发起待完成的剪贴板粘贴
    dialog.handleInput(ctrlG) // 立刻进入外部编辑器

    // 外部编辑期间旧粘贴与旧补全迟到返回，均不应篡改草稿或使外部编辑结果失效
    expect(aborted).toBe(true)
    resolvePaste('/tmp/late.png')
    resolveSuggest!({ items: [{ value: 'skill:vue', label: 'skill:vue' }], prefix: '/v' })
    await Promise.resolve()

    resolveEdit({ status: 'complete', content: 'from nvim' })
    await vi.waitFor(() => expect(tui.start).toHaveBeenCalledOnce())

    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('from nvim'))
  })

  it('ignores Ctrl+G on option-only fields and discards late edits after abort', async () => {
    const readOnly = single({ question: 'Choose', options: opts('Yes', 'No'), allowCustomAnswer: false }, { externalEditorCommand: 'nvim' })
    expect(readOnly.dialog.render(100).join('\n')).not.toContain('^g editor')
    readOnly.dialog.handleInput(ctrlG)
    expect(editInExternalEditor).not.toHaveBeenCalled()

    let resolveEdit!: (value: { status: 'complete'; content: string }) => void
    vi.mocked(editInExternalEditor).mockReturnValue(
      new Promise((resolve) => {
        resolveEdit = resolve
      }),
    )
    const controller = new AbortController()
    const { dialog, tui, done } = questionnaire([{ question: 'First' }], controller.signal, { externalEditorCommand: 'nvim' })
    dialog.handleInput(ctrlG)
    controller.abort()
    resolveEdit({ status: 'complete', content: 'too late' })
    await vi.waitFor(() => expect(tui.start).toHaveBeenCalledOnce())
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'aborted', answers: [], currentIndex: 0 })
  })
})

describe('autocomplete (@, $, /)', () => {
  it('supports @ file completion with arrow navigation and Enter without switching options or submitting', async () => {
    const { dialog, done } = single(
      { question: 'Target file', options: opts('Option A', 'Option B') },
      { autocompleteProvider: createCompletionProvider() },
    )
    dialog.handleInput('@')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('src/alpha.ts'))
    expect(dialog.capturesViewportInput).toBe(true)

    // 补全菜单打开时 ↓ 选候选而非切换问卷选项，Enter 应用补全而非提交问卷
    dialog.handleInput(down)
    dialog.handleInput('\r')
    expect(done).not.toHaveBeenCalled()
    expect(dialog.capturesViewportInput).toBe(false)
    expect(dialog.render(80).join('\n')).toContain('→ Option A')

    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('@src/beta.ts'))
  })

  it('supports $ auto-trigger and Esc closes autocomplete before canceling the question', async () => {
    const { dialog, cancel, done } = single(
      { question: 'Skill', options: opts('Default') },
      { autocompleteProvider: createCompletionProvider() },
    )
    dialog.handleInput('$')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('skill:vue'))

    // 第一次 Esc 关闭补全浮层，不取消问卷
    dialog.handleInput('\x1b')
    expect(cancel).not.toHaveBeenCalled()
    expect(dialog.capturesViewportInput).toBe(false)

    // 再次输入 $r 并按 Tab 应用补全
    dialog.handleInput('\x7f') // 删掉 $
    dialog.handleInput('$')
    dialog.handleInput('r')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('skill:react'))
    dialog.handleInput('\t')
    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('/skill:react'))
  })

  it('triggers onChange on leading / Enter completion without premature submission', async () => {
    const { dialog, onChange, done } = single(
      { question: 'Pick', options: opts('One'), multiple: true },
      { autocompleteProvider: createCompletionProvider() },
    )
    // 行首输入 /v 触发补全，清零计数后仅断言 Enter 应用补全时的兜底 onChange
    dialog.handleInput('/')
    dialog.handleInput('v')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('skill:vue'))
    onChange.mockClear()

    dialog.handleInput('\r')
    expect(done).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenCalledTimes(1)

    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(custom('/skill:vue'))
  })

  it('cancels both open menus and pending async completions on blur even when tui.select.cancel is rebound', async () => {
    const reboundKb = new KeybindingsManager(
      {
        ...TUI_KEYBINDINGS,
        'app.clipboard.pasteImage': { defaultKeys: 'ctrl+v', description: 'Paste clipboard' },
        'app.editor.external': { defaultKeys: 'ctrl+g', description: 'Open external editor' },
      },
      { 'tui.select.cancel': 'ctrl+q' },
    )
    setKeybindings(reboundKb)

    let resolvePending: ((value: { items: { value: string; label: string }[]; prefix: string } | null) => void) | undefined
    let aborted = false
    const pendingProvider: AutocompleteProvider = {
      triggerCharacters: ['@'],
      getSuggestions: (_lines, _line, _col, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve(null)
          }, { once: true })
          resolvePending = resolve
        }),
      applyCompletion: createCompletionProvider().applyCompletion,
    }
    const done = vi.fn<(result: QuestionnaireResult) => void>()
    const dialog = new AskUserQuestionnaire({
      tui: host(),
      theme,
      kb: reboundKb,
      questions: [{ question: 'First' }, { question: 'Second' }],
      autocompleteProvider: pendingProvider,
      done,
    })
    dialog.focused = true

    // 场景 1：已展开菜单在 tui.select.cancel 被重绑定（不含 Esc）时，切题仍能关闭菜单
    dialog.handleInput('@')
    await vi.waitFor(() => expect(resolvePending).toBeTypeOf('function'))
    resolvePending!({ items: [{ value: '@src/alpha.ts', label: 'src/alpha.ts' }], prefix: '@' })
    await vi.waitFor(() => expect(dialog.capturesViewportInput).toBe(true))
    dialog.handleInput(next)
    dialog.handleInput(prev)
    expect(dialog.capturesViewportInput).toBe(false)

    // 场景 2：在途异步补全尚未返回时切题，切题会 abort 请求，迟到结果不会弹回菜单
    resolvePending = undefined
    aborted = false
    dialog.handleInput('s')
    await vi.waitFor(() => expect(resolvePending).toBeTypeOf('function'))
    dialog.handleInput(next)
    expect(aborted).toBe(true)
    resolvePending!({ items: [{ value: '@src/alpha.ts', label: 'src/alpha.ts' }], prefix: '@s' })
    await Promise.resolve()

    // 切回第一题时没有残留菜单，Enter 直接提交原草稿
    dialog.handleInput(prev)
    expect(dialog.capturesViewportInput).toBe(false)
    dialog.handleInput('\r')
    dialog.handleInput('second')
    dialog.handleInput('\r')
    expect(done.mock.calls[0]![0].answers.map((item) => item.answer)).toEqual([custom('@s'), custom('second')])
  })

  it.each([false, true])('supports mid-sentence / Tab completion (multiple=%s)', async (multiple) => {
    const { dialog, done } = single(
      { question: 'Pick', options: opts('One', 'Two'), multiple },
      { autocompleteProvider: createCompletionProvider() },
    )
    if (multiple) dialog.handleInput('\t') // 空输入按 Tab 正常勾选 One
    for (const ch of 'use /r') dialog.handleInput(ch)
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('use /r'))
    dialog.handleInput('\t')
    await vi.waitFor(() => expect(dialog.render(80).join('\n')).toContain('/skill:react '))

    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith(multiple ? { selected: [0], custom: 'use /skill:react' } : custom('use /skill:react'))
  })

  it('keeps multi-select Tab toggling for path tokens and falls back when /token has no completions', async () => {
    const { dialog, done } = single(
      { question: 'Pick', options: opts('One', 'Two'), multiple: true },
      { autocompleteProvider: createCompletionProvider() },
    )
    // 含子斜杠路径不拦截 Tab，直接勾选 One
    for (const ch of 'see /tmp/file') dialog.handleInput(ch)
    dialog.handleInput('\t')
    expect(dialog.render(80).join('\n')).toContain('[x] One')

    // 输入无匹配候选的 /unknown：首次 Tab 尝试补全无果，第二次 Tab 回退为勾选 Two
    dialog.handleInput(down)
    for (const ch of ' /unknown') dialog.handleInput(ch)
    dialog.handleInput('\t')
    await Promise.resolve()
    expect(dialog.render(80).join('\n')).toContain('[ ] Two')
    dialog.handleInput('\t')
    expect(dialog.render(80).join('\n')).toContain('[x] Two')

    dialog.handleInput('\r')
    expect(done).toHaveBeenCalledWith({ selected: [0, 1], custom: 'see /tmp/file /unknown' })
  })
})
