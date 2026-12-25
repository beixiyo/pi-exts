/** 单题对话框：选项、多行答案、显式「不选择」及输入校验；题间导航由 questionnaire 管理 */
import type { Theme } from '@earendil-works/pi-coding-agent'
import type { AutocompleteProvider, Component, Focusable, KeybindingsManager, KeyId, TUI } from '@earendil-works/pi-tui'
import { Container, Editor, Spacer, Text } from '@earendil-works/pi-tui'
import { readClipboardText, saveClipboardImageToTemp } from '../../lib/clipboard'
import { editInExternalEditor, resolveExternalEditorCommand } from './external-editor'
import { formatKeys } from './keys'

/** 保留单题编辑器和选择状态，切题时不重建草稿 */
export class AskUserSelectComponent implements Component, Focusable {
  private readonly container = new Container()
  private readonly listContainer = new Container()
  private readonly message = new Text('', 1, 0)
  private readonly input: Editor
  private readonly checked = new Set<number>()
  private readonly options: readonly QuestionOption[]
  private readonly multiple: boolean
  private readonly allowInput: boolean
  private selectedIndex = 0
  private noneSelected = false
  private _focused = false
  private revision = 0
  private pasteInProgress = false
  private externalEditorInProgress = false
  private tabCompletionAttemptedAt: string | undefined

  constructor(private readonly config: AskUserSelectOptions) {
    const { theme, tui, question, placeholder, autocompleteProvider, autocompleteMaxVisible } = config
    this.options = question.options ?? []
    this.multiple = question.multiple === true
    this.allowInput = question.allowCustomAnswer !== false || question.options === undefined
    this.input = new Editor(tui, {
      borderColor: (text) => theme.fg('muted', text),
      selectList: {
        selectedPrefix: (text) => theme.fg('accent', text),
        selectedText: (text) => theme.fg('accent', text),
        description: (text) => theme.fg('muted', text),
        scrollInfo: (text) => theme.fg('dim', text),
        noMatch: (text) => theme.fg('warning', text),
      },
    }, {
      paddingX: 1,
      ...(autocompleteMaxVisible !== undefined ? { autocompleteMaxVisible } : {}),
    })
    if (this.allowInput && autocompleteProvider) {
      this.input.setAutocompleteProvider(autocompleteProvider)
    }
    // 提交由组件负责，避免 Editor 的默认提交清空草稿
    this.input.disableSubmit = true
    const initial = question.initialAnswer
    if (initial) {
      const selected = initial.selected.filter((index) => Number.isInteger(index) && index >= 0 && index < this.options.length)
      if (this.multiple) {
        for (const index of selected) this.checked.add(index)
        this.noneSelected = isNoneAnswer(initial)
      }
      else if (selected[0] !== undefined) this.selectedIndex = selected[0]
      if (initial.custom !== undefined && this.allowInput) this.input.setText(initial.custom)
    }

    this.input.onChange = () => {
      if (this.input.getText().trim()) this.noneSelected = false
      this.changed()
    }

    this.container.addChild(new Spacer(1))
    this.container.addChild(new Text(theme.fg('accent', theme.bold(question.question)), 1, 0))
    this.container.addChild(new Spacer(1))
    this.container.addChild(this.listContainer)
    if (this.allowInput) {
      this.container.addChild(
        new Text(
          theme.fg(
            'muted',
            question.placeholder ?? placeholder ?? (
              this.multiple ? 'Custom answer (added to checked items)' : this.options.length ? 'Custom answer (empty = use selection)' : 'Your answer'
            ),
          ),
          1,
          0,
        ),
      )
    }
    if (this.allowInput) this.container.addChild(this.input)
    this.container.addChild(this.message)
    const { kb } = config
    const hint = (bindings: (readonly KeyId[])[], description: string) => theme.fg('accent', formatKeys(...bindings)) + theme.fg('dim', ` ${description}`)
    const externalEditorKeys = kb.getKeys('app.editor.external')
    const hints = [
      ...(this.optionCount > 0 ? [hint([kb.getKeys('tui.select.up'), kb.getKeys('tui.select.down')], 'select')] : []),
      ...(this.multiple ? [hint([kb.getKeys('tui.input.tab')], 'toggle')] : []),
      ...(this.allowInput
        ? [
          hint([['left'], ['right']], 'cursor'),
          hint([kb.getKeys('tui.input.newLine')], 'newline'),
          hint([kb.getKeys('app.clipboard.pasteImage')], 'paste image'),
          ...(externalEditorKeys.length > 0 ? [hint([externalEditorKeys], 'editor')] : []),
        ]
        : []),
      hint([[...kb.getKeys('tui.select.confirm'), ...kb.getKeys('tui.input.submit')]], 'confirm'),
      hint([kb.getKeys('tui.select.cancel')], 'cancel'),
    ]
    this.container.addChild(new Text(hints.join(theme.fg('dim', ' · ')), 1, 0))
    this.container.addChild(new Spacer(1))
    this.updateList()
  }

  /** Focusable：转发焦点供 IME 定位；焦点变化使待完成粘贴失效 */
  get focused(): boolean {
    return this._focused
  }

  set focused(value: boolean) {
    if (this._focused !== value) this.revision++
    this._focused = value
    this.tabCompletionAttemptedAt = undefined
    if (!value) this.cancelAutocomplete()
    this.input.focused = value && this.allowInput
  }

  /** 全屏模式下补全菜单打开时优先接管 PageUp/PageDown 等视口按键 */
  get capturesViewportInput(): boolean {
    return this.allowInput && this.input.capturesViewportInput
  }

  /** 处理单题按键；补全打开时由 Editor 接管导航/确认/取消，纯输入题的上下键保留给多行编辑器 */
  handleInput(data: string): void {
    const { kb, onCancel } = this.config
    // 分块括号粘贴期间不把粘贴内容中的控制字符当成提交、导航或外部编辑器触发
    if (this.pasteInProgress || data.includes('\x1b[200~')) {
      this.pasteInProgress = !data.includes('\x1b[201~')
      if (this.allowInput) this.input.handleInput(data)
      return
    }
    if (this.externalEditorInProgress) return
    if (kb.matches(data, 'app.editor.external')) {
      if (this.allowInput) void this.openExternalEditor()
      return
    }
    if (kb.matches(data, 'app.clipboard.pasteImage')) {
      if (this.allowInput) void this.pasteFromClipboard()
      return
    }
    if (this.allowInput && this.input.isShowingAutocomplete()) {
      const before = this.input.getText()
      const revision = this.revision
      this.input.handleInput(data)
      const after = this.input.getText()
      // Editor 对行首 "/" 命令名按 Enter 补全时会走 submit 分支（且 disableSubmit 为 true）而跳过 onChange
      if (after !== before && revision === this.revision) {
        if (after.trim()) this.noneSelected = false
        this.changed()
      }
      return
    }
    if (kb.matches(data, 'tui.select.cancel')) {
      onCancel()
      return
    }
    if (kb.matches(data, 'tui.input.newLine')) {
      if (this.allowInput) this.input.handleInput(data)
      return
    }
    if (kb.matches(data, 'tui.select.confirm') || kb.matches(data, 'tui.input.submit')) {
      this.submit()
      return
    }
    if (this.multiple && kb.matches(data, 'tui.input.tab')) {
      if (this.tryMidSentenceSlashCompletion(data)) return
      if (this.selectedIndex === this.options.length) {
        this.noneSelected = !this.noneSelected
        if (this.noneSelected) {
          this.checked.clear()
          this.input.setText('')
        }
      }
      else {
        this.noneSelected = false
        if (this.checked.has(this.selectedIndex)) this.checked.delete(this.selectedIndex)
        else this.checked.add(this.selectedIndex)
      }
      this.changed()
      return
    }
    if (this.optionCount > 0 && (kb.matches(data, 'tui.select.up') || kb.matches(data, 'tui.select.down'))) {
      const direction = kb.matches(data, 'tui.select.up') ? -1 : 1
      const next = Math.max(0, Math.min(this.optionCount - 1, this.selectedIndex + direction))
      if (next !== this.selectedIndex) {
        this.selectedIndex = next
        if (!this.multiple && !this.input.getText().trim()) this.changed()
        else this.updateList()
      }
      return
    }
    if (this.allowInput) this.input.handleInput(data)
  }

  /** 是否正在接收括号粘贴，供上层避免拦截粘贴中的导航序列 */
  get isPasting(): boolean {
    return this.pasteInProgress
  }

  /** 是否正在外部编辑器中编辑，供上层避免在编辑期间响应题间导航 */
  get isEditingExternally(): boolean {
    return this.externalEditorInProgress
  }

  /** 渲染时由 Editor 根据终端列宽自动折行并保持光标可见 */
  render(width: number): readonly string[] {
    return this.container.render(width)
  }

  /** 使主题及子组件缓存失效 */
  invalidate(): void {
    this.container.invalidate()
  }

  private get optionCount(): number {
    return this.options.length + (this.multiple ? 1 : 0)
  }

  /** 未操作的多选题不能提交；空答案只能来自主动勾选「不选择」 */
  private submit(): void {
    const value = this.input.getExpandedText()
    const custom = this.allowInput ? value.trim() : ''
    if (this.multiple) {
      const selected = [...this.checked].sort((a, b) => a - b)
      if (selected.length > 0 || custom || this.noneSelected) this.confirm({ selected, ...(custom && { custom }) })
      else {
        this.message.setText(
          this.config.theme.fg(
            'warning',
            this.allowInput
              ? 'Use Tab to select an answer or None of the above, or type a custom answer.'
              : 'Use Tab to select an option or None of the above.',
          ),
        )
        this.config.tui.requestRender()
      }
      return
    }
    // 纯输入题保留原始文本（允许空字符串）；单选题的自定义文本替代选项
    if (this.options.length === 0) this.confirm({ selected: [], custom: value })
    else this.confirm(custom ? { selected: [], custom } : { selected: [this.selectedIndex] })
  }

  private confirm(answer: Answer): void {
    const error = this.config.question.validate?.(answer)
    if (error) {
      this.message.setText(this.config.theme.fg('warning', error))
      this.config.tui.requestRender()
      return
    }
    this.config.onSubmit(answer)
  }

  /** 任何答案变化都使上层的已确认答案失效，避免回退修改后提交旧值 */
  private changed(): void {
    this.revision++
    this.tabCompletionAttemptedAt = undefined
    this.message.setText('')
    this.config.onChange()
    this.updateList()
  }

  /** 异步粘贴只写回仍在当前焦点、未处于外部编辑、且未发生新编辑的原始草稿 */
  private async pasteFromClipboard(): Promise<void> {
    const revision = this.revision
    const text = (await saveClipboardImageToTemp()) ?? await readClipboardText()
    if (!text || !this.focused || this.externalEditorInProgress || revision !== this.revision) return
    this.input.insertTextAtCursor(text)
    this.config.tui.requestRender()
  }

  /** 暂停 TUI 并拉起外部编辑器，退出后恢复渲染并回写仍在焦点的当前草稿 */
  private async openExternalEditor(): Promise<void> {
    if (this.externalEditorInProgress) return
    // 先取消进行中的异步补全并递增 revision，使先前已发起的异步粘贴失效
    this.cancelAutocomplete()
    this.revision++
    this.externalEditorInProgress = true
    const content = this.input.getExpandedText()
    const revision = this.revision
    const command = this.config.externalEditorCommand
      ?? resolveExternalEditorCommand({ cwd: this.config.cwd, projectTrusted: false })
    this.config.tui.stop?.()
    try {
      const result = await editInExternalEditor({ command, content, cwd: this.config.cwd })
      if (!this.focused || revision !== this.revision) return
      if (result.status === 'failed') {
        this.message.setText(this.config.theme.fg('warning', result.message))
        return
      }
      this.message.setText('')
      if (result.content !== content) this.input.setText(result.content)
    }
    finally {
      this.externalEditorInProgress = false
      this.config.tui.start?.()
      this.config.tui.requestRender(true)
    }
  }

  /**
   * 失焦或打开外部编辑器前彻底取消补全（含已展开菜单、debounce 定时器与在途异步请求）
   *
   * 复用 Editor.setAutocompleteProvider 公开入口，不依赖 tui.select.cancel 的具体按键绑定
   */
  private cancelAutocomplete(): void {
    if (this.allowInput && this.config.autocompleteProvider) {
      this.input.setAutocompleteProvider(this.config.autocompleteProvider)
    }
  }

  /**
   * 多选题下仅当光标前正在输入无子斜杠的 /cmd token 且本位置尚未尝试补全时，将 Tab 让给编辑器
   *
   * 排除 /tmp/file 等路径；若无候选（例如 /unknown 或未安装 slash-anywhere），再次按 Tab 自动回退为勾选选项
   */
  private tryMidSentenceSlashCompletion(data: string): boolean {
    if (!this.allowInput || !this.config.autocompleteProvider) return false
    const { line, col } = this.input.getCursor()
    const beforeCursor = (this.input.getLines()[line] ?? '').slice(0, col)
    if (!/(?:^|\s)\/[^/\s]*$/.test(beforeCursor)) return false
    const snapshot = `${this.revision}:${line}:${col}`
    if (this.tabCompletionAttemptedAt === snapshot) return false
    this.tabCompletionAttemptedAt = snapshot
    this.input.handleInput(data)
    return true
  }

  private updateList(): void {
    this.listContainer.clear()
    const { theme } = this.config
    const options = this.multiple ? [...this.options, { label: NONE_OF_THE_ABOVE }] : this.options
    for (const [index, option] of options.entries()) {
      const checked = index === this.options.length ? this.noneSelected : this.checked.has(index)
      const checkbox = this.multiple ? (checked ? '[x] ' : '[ ] ') : ''
      const text = index === this.selectedIndex
        ? theme.fg('accent', `→ ${checkbox}${option.label}`)
        : theme.fg('text', `  ${checkbox}${option.label}`)
      this.listContainer.addChild(new Text(text, 1, 0))
      if (option.description) {
        // 描述与选项文字对齐，长文本由 Text 按终端宽度折行
        const indent = ' '.repeat(2 + checkbox.length)
        this.listContainer.addChild(new Text(theme.fg('muted', `${indent}${option.description}`), 1, 0))
      }
    }
  }
}

/** 多选题追加的互斥选项文案 */
export const NONE_OF_THE_ABOVE = 'None of the above'

/** 多选题提交时既未勾选也未输入，即用户主动选择了「None of the above」 */
export function isNoneAnswer(answer: Answer): boolean {
  return answer.selected.length === 0 && answer.custom === undefined
}

/** 选中项的 label，按 options 顺序 */
export function selectedLabels(question: OneQuestion, answer: Answer): string[] {
  return answer.selected.flatMap((index) => question.options?.[index]?.label ?? [])
}

/** 供界面回显的单行摘要 */
export function summarizeAnswer(question: OneQuestion, answer: Answer): string {
  if (question.multiple && isNoneAnswer(answer)) return '(none)'
  const parts = [...selectedLabels(question, answer), ...(answer.custom === undefined ? [] : [answer.custom || '(empty)'])]
  return parts.join(', ') || '(empty)'
}

/** 单题选项 */
export interface QuestionOption {
  label: string
  /** 选项下方的补充说明，例如取舍或影响 */
  description?: string
}

/** 单题定义 */
export interface OneQuestion {
  question: string
  options?: QuestionOption[]
  /** 有选项时是否允许自定义文本
   * @default true
   */
  allowCustomAnswer?: boolean
  /** 调用方提供的初始草稿 */
  initialAnswer?: Answer
  /** 返回校验提示时不确认当前题 */
  validate?: (answer: Answer) => string | undefined
  /** 是否多选；启用后自动添加互斥的「不选择」 @default false */
  multiple?: boolean
  /** 自定义输入提示；缺省使用工具配置或模式对应的内置文案 */
  placeholder?: string
}

/**
 * 单题答案：选中项与用户输入分开记录，避免自定义文本与选项混淆
 * - 单选题：选中一项，或输入自定义文本（此时 selected 为空）
 * - 多选题：selected 与 custom 可同时存在；两者皆空表示主动选择「None of the above」
 * - 纯输入题：只有 custom，可以是空字符串
 */
export interface Answer {
  /** 选中项在 options 中的下标，升序 */
  selected: number[]
  /** 用户输入的自定义文本 */
  custom?: string
}

/** 单题组件依赖与事件，生命周期和题间导航由调用方管理 */
interface AskUserSelectOptions {
  tui: TUI
  theme: Theme
  kb: KeybindingsManager
  question: OneQuestion
  placeholder?: string
  autocompleteProvider?: AutocompleteProvider
  autocompleteMaxVisible?: number
  externalEditorCommand?: string
  cwd?: string
  onSubmit: (answer: Answer) => void
  onCancel: () => void
  onChange: () => void
}
