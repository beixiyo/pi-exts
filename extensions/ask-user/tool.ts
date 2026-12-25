/** ask_user 工具契约：批量澄清问题、可回退修改的问卷，以及明确区分选项/自定义文本/空选/取消的 Q/A 结果 */
import type { ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { readExtensionConfig } from '../../lib/settings'
import { resolveEditorSupport } from './autocomplete'
import { type Answer, isNoneAnswer, type OneQuestion, selectedLabels } from './dialog'
import { askWithDialogs } from './fallback'
import { AskUserQuestionnaire, type QuestionnaireResult } from './questionnaire'
import { isStr } from '../../lib/is'

const optionSchema = Type.Union([
  Type.String({ minLength: 1 }),
  Type.Object({
    label: Type.String({ minLength: 1, description: 'Short option text shown to the user' }),
    description: Type.Optional(Type.String({ description: 'Optional detail shown under the option, such as its trade-off or impact' })),
  }),
])

const singleQuestion = {
  question: Type.String({ minLength: 1, description: 'One short, specific question; include enough context to make the decision' }),
  options: Type.Optional(Type.Array(optionSchema, {
    description:
      'Suggested answers, as plain strings or { label, description } objects. Custom text is always allowed. Omit for free input. Multi-select automatically adds an exclusive None of the above option; do not add it yourself',
  })),
  multiple: Type.Optional(Type.Boolean({
    description:
      'Allow multiple answers (default false). Users can check several options plus custom text. Empty selection requires explicitly choosing None of the above',
  })),
  placeholder: Type.Optional(Type.String({
    description: 'Optional hint for the custom-answer editor',
  })),
}

const parameters = Type.Object({
  questions: Type.Array(Type.Object(singleQuestion), {
    minItems: 1,
    description: 'Batch related questions in one call. Users can revisit and edit answers before final submission',
  }),
})

/** 工具调用未带 placeholder 时的输入提示（settings.askUser.placeholder） */
function defaultPlaceholder(): string | undefined {
  const value = readExtensionConfig('askUser')?.placeholder
  return isStr(value) && value ? value : undefined
}

/** 模型参数在入口统一转成对话框使用的题目 */
function toQuestions(params: AskUserParams): OneQuestion[] {
  return params.questions.map(({ question, options, multiple, placeholder }) => ({
    question,
    ...(options && { options: options.map((option) => isStr(option) ? { label: option } : option) }),
    ...(multiple !== undefined && { multiple }),
    ...(placeholder !== undefined && { placeholder }),
  }))
}

/**
 * 每题两行，保留原题号；选项与自定义文本分开并用 JSON 字符串表示，避免分隔符歧义
 *
 * 形如 `A1: selected ["Red", "Blue"]; custom "purple"`，主动空选为 `A1: none of the above`
 */
export function formatAnswers(questions: OneQuestion[], answers: QuestionnaireResult['answers']): string {
  return answers.map(({ index, answer }) => {
    const question = questions[index]!
    return `Q${index + 1}: ${question.question}\nA${index + 1}: ${formatAnswer(question, answer)}`
  }).join('\n\n')
}

function formatAnswer(question: OneQuestion, answer: Answer): string {
  if (question.multiple && isNoneAnswer(answer)) return 'none of the above'
  const labels = selectedLabels(question, answer)
  return [
    ...(labels.length ? [`selected [${labels.map((label) => JSON.stringify(label)).join(', ')}]`] : []),
    ...(answer.custom === undefined ? [] : [`custom ${JSON.stringify(answer.custom)}`]),
  ].join('; ')
}

/** TUI 用完整问卷；RPC 等只支持基础对话框的宿主逐题降级 */
async function collect(ctx: ExtensionContext, questions: OneQuestion[], signal: AbortSignal | undefined): Promise<QuestionnaireResult> {
  const placeholder = defaultPlaceholder()
  if (ctx.mode !== 'tui') return askWithDialogs(ctx.ui, questions, { placeholder, signal })

  const firstQuestion = questions[0]!.question.split(/\r?\n/, 1)[0]?.trim() || 'Answer questions'
  const editorSupport = resolveEditorSupport(ctx)
  return ctx.ui.custom<QuestionnaireResult>(
    (tui, theme, kb, done) =>
      new AskUserQuestionnaire({
        tui,
        theme,
        kb,
        done,
        questions,
        placeholder,
        ...editorSupport,
        signal,
      }),
    { blocked: { kind: 'question', message: firstQuestion } },
  )
}

/** 供扩展注册的批量澄清工具 */
export const askUserTool: ToolDefinition<typeof parameters> = {
  name: 'ask_user',
  label: 'Ask user',
  description:
    'Ask the user to resolve uncertainties before proceeding. Use for unclear requirements, scope, preferences, trade-offs, or permission; do not guess user intent. Batch related questions in `questions`. Supports suggested options with optional descriptions, multiple selections, and custom text. Answers list chosen options as `selected` and text the user typed as `custom`. Users can revise answers before submitting; cancellation is not approval.',
  promptSnippet: 'Ask the user to clarify requirements or decisions before acting on assumptions.',
  promptGuidelines: [
    'Whenever a requirement, intended behavior, scope, preference, trade-off, or permission is unclear, use ask_user before implementing or taking the affected action. Do not silently choose for the user. Investigate facts available in code, docs, or tools yourself; ask about any remaining uncertainty rather than guess.',
    'Batch related, specific questions in one ask_user call. If dialogs are unavailable or canceled, ask unresolved questions in chat; never treat cancellation or an empty answer as consent.',
  ],
  executionMode: 'sequential',
  parameters,

  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    if (!ctx.hasUI) {
      return {
        content: [{ type: 'text', text: 'ask_user requires an interactive UI. Ask the user in plain text instead.' }],
        isError: true,
        details: undefined,
      }
    }
    if (signal?.aborted) {
      return { content: [{ type: 'text', text: 'Dialog aborted' }], isError: true, details: undefined }
    }
    if (params.questions.length === 0) {
      return { content: [{ type: 'text', text: 'Provide at least one question.' }], isError: true, details: undefined }
    }

    const questions = toQuestions(params)
    const result = await collect(ctx, questions, signal)
    const collected = formatAnswers(questions, result.answers)
    if (result.status !== 'completed') {
      const reason = result.status === 'aborted' ? 'Dialog aborted' : 'The user canceled'
      return {
        content: [{
          type: 'text',
          text: `${reason} at question ${result.currentIndex + 1} of ${questions.length}.${
            collected ? ` Confirmed answers:\n\n${collected}\n\n` : ' '
          }Unlisted questions are unanswered. Do not treat cancellation as approval or retry the dialogs; ask unresolved questions in plain text.`,
        }],
        isError: true,
        details: undefined,
      }
    }
    return {
      content: [{ type: 'text', text: `The user answered ${questions.length} question${questions.length > 1 ? 's' : ''}:\n\n${collected}` }],
      details: undefined,
    }
  },
}

type AskUserParams = Static<typeof parameters>
