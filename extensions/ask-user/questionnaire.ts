/** 多题问卷：统一管理题间导航、保留草稿、答案确认与取消/中止生命周期 */
import type { Theme } from '@earendil-works/pi-coding-agent'
import type { AutocompleteProvider, Component, Focusable, KeybindingsManager, TUI } from '@earendil-works/pi-tui'
import { Key, matchesKey, Text } from '@earendil-works/pi-tui'
import { formatKeyHint } from '../../lib/key-hints'
import { type Answer, AskUserSelectComponent, type OneQuestion, summarizeAnswer } from './dialog'
import { formatKeys } from './keys'

/** 一个 custom UI 实例承载整组问题，Alt+左右切题不会销毁编辑器 */
export class AskUserQuestionnaire implements Component, Focusable {
  private readonly dialogs: AskUserSelectComponent[]
  private readonly answers = new Map<number, Answer>()
  private readonly dirty = new Set<number>()
  private editingFromReview?: { index: number; previous?: Answer }
  private reviewDialog?: AskUserSelectComponent
  private currentIndex = 0
  private _focused = false
  private closed = false

  constructor(private readonly config: QuestionnaireOptions) {
    this.dialogs = config.questions.map((question, index) => this.createField(index, question.initialAnswer))
    if (config.review) {
      config.questions.forEach((question, index) => {
        if (question.initialAnswer !== undefined) this.answers.set(index, question.initialAnswer)
      })
      if (!this.dialogs.length) this.review()
    }
    config.signal?.addEventListener('abort', this.abort, { once: true })
    if (config.signal?.aborted) this.abort()
  }

  /** 仅当前题目持有光标焦点 */
  get focused(): boolean {
    return this._focused
  }

  set focused(value: boolean) {
    this._focused = value
    const dialog = this.reviewDialog ?? this.dialogs[this.currentIndex]
    if (dialog) dialog.focused = value && !this.closed
  }

  /** 全屏模式下透传当前活动子题的视口输入捕获状态（如打开补全菜单时） */
  get capturesViewportInput(): boolean {
    const dialog = this.reviewDialog ?? this.dialogs[this.currentIndex]
    return dialog?.capturesViewportInput ?? false
  }

  /** Alt+左右专用于切题；普通左右键始终交给输入框 */
  handleInput(data: string): void {
    if (this.closed) return
    if (this.reviewDialog) {
      this.reviewDialog.handleInput(data)
      this.config.tui.requestRender()
      return
    }
    const dialog = this.dialogs[this.currentIndex]!
    if (dialog.isEditingExternally) return
    if (!dialog.isPasting && this.config.review && matchesKey(data, Key.alt('d'))) {
      this.finish('declined')
      return
    }
    if (!dialog.isPasting && this.config.review?.optional?.has(this.currentIndex) && matchesKey(data, Key.alt('down'))) {
      this.answers.delete(this.currentIndex)
      this.dirty.delete(this.currentIndex)
      this.resetField(this.currentIndex, undefined)
      this.advance(this.currentIndex)
    }
    else if (!dialog.isPasting && !data.includes('\x1b[200~') && matchesKey(data, Key.alt('left'))) {
      if (!this.editingFromReview) this.navigate(this.currentIndex - 1)
    }
    else if (!dialog.isPasting && !data.includes('\x1b[200~') && matchesKey(data, Key.alt('right'))) {
      if (!this.editingFromReview) this.navigate(this.currentIndex + 1)
    }
    else {
      dialog.handleInput(data)
    }
    this.config.tui.requestRender()
  }

  /** 显示当前位置及确认进度；最后一题 Enter 才尝试提交整组 */
  render(width: number): string[] {
    const banner = this.config.review?.heading ? new Text(this.config.theme.fg('accent', this.config.review.heading), 1, 0).render(width) : []
    if (this.reviewDialog) return [...banner, ...this.reviewDialog.render(width)]
    const count = this.dialogs.length
    const progress = `Question ${this.currentIndex + 1}/${count} · ${this.answers.size}/${count} confirmed`
    const { theme, kb } = this.config
    const hint = count > 1
      ? theme.fg('dim', ' · ') + theme.fg('accent', formatKeys(['alt+left'], ['alt+right'])) + theme.fg('dim', ' switch · ')
        + theme.fg('accent', formatKeys([...kb.getKeys('tui.select.confirm'), ...kb.getKeys('tui.input.submit')]))
        + theme.fg('dim', this.config.review ? ' confirm / review on last field' : ' confirm / submit on last question')
      : ''
    const skip = this.config.review?.optional?.has(this.currentIndex)
      ? theme.fg('dim', ' · ') + formatKeyHint(theme, 'Alt+↓', 'skip')
      : ''
    const decline = this.config.review
      ? theme.fg('dim', ' · ') + formatKeyHint(theme, 'Alt+D', 'decline form')
      : ''
    return [
      ...banner,
      ...new Text(theme.fg('dim', progress) + hint + skip + decline, 1, 0).render(width),
      ...this.dialogs[this.currentIndex]!.render(width),
    ]
  }

  /** 全部草稿同步失效，以便回退时应用最新主题 */
  invalidate(): void {
    for (const dialog of this.dialogs) dialog.invalidate()
    this.reviewDialog?.invalidate()
  }

  /** 清理中止监听器并使所有待完成粘贴失效；可重复调用 */
  dispose(): void {
    this.closed = true
    this.config.signal?.removeEventListener('abort', this.abort)
    for (const dialog of this.dialogs) dialog.focused = false
    if (this.reviewDialog) this.reviewDialog.focused = false
  }

  private readonly abort = (): void => this.finish('aborted')

  private navigate(index: number): void {
    if (index < 0 || index >= this.dialogs.length || index === this.currentIndex) return
    this.dialogs[this.currentIndex]!.focused = false
    this.currentIndex = index
    this.dialogs[index]!.focused = this.focused
  }

  private createField(index: number, initialAnswer: Answer | undefined): AskUserSelectComponent {
    const {
      tui,
      theme,
      kb,
      placeholder,
      questions,
      review,
      autocompleteProvider,
      autocompleteMaxVisible,
      externalEditorCommand,
      cwd,
    } = this.config
    return new AskUserSelectComponent({
      tui,
      theme,
      kb,
      placeholder,
      autocompleteProvider,
      autocompleteMaxVisible,
      externalEditorCommand,
      cwd,
      question: { ...questions[index]!, initialAnswer },
      onSubmit: (answer) => this.confirm(index, answer),
      onCancel: () => this.cancelField(),
      onChange: () => {
        if (review) this.dirty.add(index)
        else this.answers.delete(index)
      },
    })
  }

  private resetField(index: number, answer: Answer | undefined): void {
    this.dialogs[index]!.focused = false
    this.dialogs[index] = this.createField(index, answer)
    this.dialogs[index]!.focused = this.focused && index === this.currentIndex
  }

  private confirm(index: number, answer: Answer): void {
    this.dirty.delete(index)
    this.answers.set(index, answer)
    this.advance(index)
  }

  private advance(index: number): void {
    if (this.editingFromReview) {
      this.editingFromReview = undefined
      this.review()
      return
    }
    if (index < this.dialogs.length - 1) {
      this.navigate(index + 1)
      return
    }
    // 允许 Alt+→ 跳过未答题，但不能将其误报为已回答
    const missing = this.dialogs.findIndex((_, i) => this.dirty.has(i) || (!this.answers.has(i) && !this.config.review?.optional?.has(i)))
    if (missing >= 0) this.navigate(missing)
    else if (this.config.review) this.review()
    else this.finish('completed')
  }

  private cancelField(): void {
    const edit = this.editingFromReview
    if (!edit) {
      this.finish('cancelled')
      return
    }
    this.editingFromReview = undefined
    this.dirty.delete(edit.index)
    this.resetField(edit.index, edit.previous)
    this.review()
  }

  private review(): void {
    const review = this.config.review!
    const current = this.dialogs[this.currentIndex]
    if (current) current.focused = false
    const fields = this.config.questions.map((question, index) => {
      const answer = this.answers.get(index)
      const text = answer === undefined ? '(omitted)' : summarizeAnswer(question, answer)
      const safe = text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
      return `${index + 1}. ${review.labels?.[index] ?? question.question}: ${safe.length > 160 ? `${safe.slice(0, 159)}…` : safe}`
    })
    const { tui, theme, kb } = this.config

    this.reviewDialog = new AskUserSelectComponent({
      tui,
      theme,
      kb,
      question: {
        question: 'Review answers · select a field to edit',
        options: [{ label: 'Submit' }, ...fields.map((label) => ({ label })), { label: 'Decline form' }],
        allowCustomAnswer: false,
      },
      onSubmit: ({ selected: [choice] }) => {
        if (choice === undefined) return
        if (choice === 0) this.finish('completed')
        else if (choice === fields.length + 1) this.finish('declined')
        else {
          const index = choice - 1
          this.reviewDialog!.focused = false
          this.reviewDialog = undefined
          this.editingFromReview = { index, previous: this.answers.get(index) }
          this.currentIndex = index
          this.dialogs[index]!.focused = this.focused
        }
      },
      onCancel: () => this.finish('cancelled'),
      onChange() {},
    })
    this.reviewDialog.focused = this.focused
  }

  private finish(status: QuestionnaireResult['status']): void {
    if (this.closed) return
    const answers = [...this.answers.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, answer]) => ({ index, question: this.config.questions[index]!.question, answer }))
    this.dispose()
    this.config.done({ status, answers, currentIndex: this.currentIndex })
  }
}

/** 整组交互结果；只返回明确确认的答案，题号保留原始位置 */
export interface QuestionnaireResult {
  status: 'completed' | 'cancelled' | 'aborted' | 'declined'
  answers: { index: number; question: string; answer: Answer }[]
  currentIndex: number
}

/** 整组组件的运行时依赖 */
interface QuestionnaireOptions {
  tui: TUI
  theme: Theme
  kb: KeybindingsManager
  questions: OneQuestion[]
  placeholder?: string
  autocompleteProvider?: AutocompleteProvider
  autocompleteMaxVisible?: number
  externalEditorCommand?: string
  cwd?: string
  signal?: AbortSignal
  /** 启用最终审阅、显式拒绝和可选题跳过 */
  review?: { heading?: string; optional?: ReadonlySet<number>; labels?: string[] }
  done: (result: QuestionnaireResult) => void
}
