/** 无自定义组件的宿主（RPC 等）：逐题用 select / input 对话框降级提问 */
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { type Answer, NONE_OF_THE_ABOVE, type OneQuestion } from './dialog'
import type { QuestionnaireResult } from './questionnaire'

const OTHER = 'Other (type your own answer)'
const DONE = 'Done'
const SKIP = 'Skip (leave unanswered)'

/**
 * 逐题询问；任一题取消即停止，只返回已确认的答案
 *
 * 多选题通过反复 select 切换勾选，直到用户选择 Done 或 None of the above
 */
export async function askWithDialogs(
  ui: DialogUI,
  questions: OneQuestion[],
  options: DialogOptions = {},
): Promise<QuestionnaireResult> {
  const answers: QuestionnaireResult['answers'] = []
  for (const [index, question] of questions.entries()) {
    const position = questions.length > 1 ? `(${index + 1}/${questions.length}) ` : ''
    const title = `${options.heading ? `${options.heading}\n` : ''}${position}${question.question}`
    const answer = await askOne(ui, title, question, { ...options, optional: options.optional?.has(index) === true })
    if (options.signal?.aborted) return { status: 'aborted', answers, currentIndex: index }
    if (!answer) return { status: 'cancelled', answers, currentIndex: index }
    if (answer !== 'skip') answers.push({ index, question: question.question, answer })
  }
  return { status: 'completed', answers, currentIndex: Math.max(0, questions.length - 1) }
}

async function askOne(
  ui: DialogUI,
  title: string,
  question: OneQuestion,
  { placeholder, signal, optional }: Omit<DialogOptions, 'optional'> & { optional: boolean },
): Promise<Answer | 'skip' | undefined> {
  const hint = question.placeholder ?? placeholder
  const options = question.options ?? []
  const allowCustom = question.allowCustomAnswer !== false
  const checked = new Set<number>()
  let notice = ''

  while (!signal?.aborted) {
    const heading = notice ? `${title}\n${notice}` : title
    const candidate = await (async (): Promise<Answer | 'retry' | 'skip' | undefined> => {
      if (!options.length) {
        const text = await ui.input(heading, optional ? `${hint ?? 'Your answer'} (empty = skip)` : hint, { signal })
        if (text === undefined) return
        return optional && !text ? 'skip' : { selected: [], custom: text }
      }

      const items = options.map((option, i) => {
        const box = question.multiple ? (checked.has(i) ? '[x] ' : '[ ] ') : ''
        return `${box}${option.label}${option.description ? ` — ${option.description}` : ''}`
      })
      const controls = [
        ...(allowCustom ? [OTHER] : []),
        ...(question.multiple ? [checked.size ? DONE : NONE_OF_THE_ABOVE] : []),
        ...(optional ? [SKIP] : []),
      ]
      const labels = disambiguate([...items, ...controls])
      const choice = await ui.select(heading, labels, { signal })
      const picked = choice === undefined ? -1 : labels.indexOf(choice)
      if (picked < 0) return

      if (picked < options.length) {
        if (!question.multiple) return { selected: [picked] }
        if (checked.has(picked)) checked.delete(picked)
        else checked.add(picked)
        return 'retry'
      }
      const control = controls[picked - options.length]
      if (control === SKIP) return 'skip'
      const selected = [...checked].sort((a, b) => a - b)
      if (control !== OTHER) return { selected }

      // 关闭或留空自定义输入时回到选项列表，而不是取消整题
      const text = (await ui.input(heading, hint ?? 'Your own answer', { signal }))?.trim()
      if (!text) return 'retry'
      return { selected: question.multiple ? selected : [], custom: text }
    })()

    if (candidate === undefined || candidate === 'skip') return candidate
    if (candidate === 'retry') {
      notice = ''
      continue
    }
    const error = question.validate?.(candidate)
    if (!error) return candidate
    notice = error
  }
}

/** select 只回传选中文本；有重复文本时统一加编号以便还原下标 */
function disambiguate(labels: string[]): string[] {
  return new Set(labels).size === labels.length ? labels : labels.map((label, i) => `${i + 1}. ${label}`)
}

type DialogUI = Pick<ExtensionUIContext, 'select' | 'input'>

interface DialogOptions {
  /** 题目未提供 placeholder 时的输入提示 */
  placeholder?: string
  signal?: AbortSignal
  /** 每个对话框标题前的说明，例如发起表单的 agent */
  heading?: string
  /** 可跳过的题目下标；跳过的题不出现在结果里 */
  optional?: ReadonlySet<number>
}
