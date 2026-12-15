import type { CreateElicitationResponse, ElicitationContentValue, ElicitationFormMode } from '@agentclientprotocol/sdk'
import { ElicitationPropertySchema as Property, MultiSelectItems } from '@agentclientprotocol/sdk'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { resolveEditorSupport } from '../ask-user/autocomplete'
import type { Answer, OneQuestion } from '../ask-user/dialog'
import { AskUserQuestionnaire, type QuestionnaireResult } from '../ask-user/questionnaire'
import { abortable } from './connection'

export const elicitationCancelled: CreateElicitationResponse = { action: 'cancel' }
const invalid = Symbol('invalid elicitation answer')

/** 整张 ACP 表单共用一次 ask-user 问卷交互 */
export async function elicit(
  request: ElicitationFormMode & { message: string },
  agentId: string,
  ctx: ExtensionContext | undefined,
  signal: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (signal.aborted || !ctx?.hasUI || ctx.mode !== 'tui') return elicitationCancelled
  const schema = request.requestedSchema
  const properties = Object.entries(schema.properties ?? {})
  const required = new Set(schema.required ?? [])

  const fields = properties.flatMap(([key, raw]) => {
    const field = supportedField(raw)
    if (!field) return []
    const choices = fieldChoices(field)
    return feasible(field, choices) ? [{ key, field, choices }] : []
  })
  const title = `${display(agentId, 80)} · ${display(request.message, 160)}`

  try {
    if (fields.length !== properties.length || [...required].some((key) => !Object.hasOwn(schema.properties ?? {}, key))) {
      const decline = 'Decline form'
      const reply = await ctx.ui.select(`${title}\nThis form contains unsupported or unsatisfiable constraints.`, [decline], { signal })
      return !signal.aborted && reply === decline ? { action: 'decline' } : elicitationCancelled
    }

    const questions = fields.map(({ key, field, choices }) => makeQuestion(key, field, choices))
    const optional = new Set(fields.flatMap(({ key }, i) => required.has(key) ? [] : [i]))
    const editorSupport = resolveEditorSupport(ctx)
    const result = await abortable(() =>
      ctx.ui.custom<QuestionnaireResult>(
        (tui, theme, kb, done) =>
          new AskUserQuestionnaire({
            tui,
            theme,
            kb,
            done,
            signal,
            ...editorSupport,
            questions: questions.map((item) => item.question),
            review: { heading: title, optional, labels: fields.map(({ key, field }) => fieldLabel(key, field)) },
          }),
        { blocked: { kind: 'question', message: title } },
      ), signal)

    if (signal.aborted) return elicitationCancelled
    if (result.status === 'declined') return { action: 'decline' }
    if (result.status !== 'completed') return elicitationCancelled
    const values = new Map<string, ElicitationContentValue>()

    for (const { index, answer } of result.answers) {
      const entry = fields[index]
      const value = questions[index]?.decode(answer)
      if (entry && value !== undefined) values.set(entry.key, value)
    }
    if ([...required].some((key) => !values.has(key))) return elicitationCancelled
    return { action: 'accept', content: Object.fromEntries(values) }
  }
  catch { /* UI 关闭或回合已中止 */ }
  return elicitationCancelled
}

function supportedField(field: Parameters<typeof Property.isString>[0]) {
  // 不在 Pi 主线程执行 agent 提供的正则，也不猜测扩展字段的语义
  if (Property.isString(field) && field.pattern == null) return field
  if (Property.isBoolean(field) || Property.isNumber(field) || Property.isInteger(field)) return field
  if (Property.isArray(field) && (MultiSelectItems.isTitled(field.items) || MultiSelectItems.isString(field.items))) return field
}

type Field = NonNullable<ReturnType<typeof supportedField>>
type Choice = { const: string; title: string }

function fieldChoices(field: Field): Choice[] | undefined {
  const plain = (value: string) => ({ const: value, title: value })
  if (field.type === 'string') return field.oneOf ?? field.enum?.map(plain)
  if (field.type === 'array') {
    if (MultiSelectItems.isTitled(field.items)) return field.items.anyOf
    if (MultiSelectItems.isString(field.items)) return field.items.enum.map(plain)
  }
}

function feasible(field: Field, choices: Choice[] | undefined): boolean {
  if (field.type === 'array') {
    return (field.minItems ?? 0) <= Math.min(field.maxItems ?? Infinity, new Set(choices?.map(({ const: value }) => value)).size)
  }
  if (field.type === 'string') {
    return (field.minLength ?? 0) <= (field.maxLength ?? Infinity)
      && (!choices || choices.some(({ const: value }) => valid(field, choices, value)))
  }
  if (field.type === 'integer') {
    return Math.max(-Number.MAX_SAFE_INTEGER, Math.ceil(field.minimum ?? -Infinity))
      <= Math.min(Number.MAX_SAFE_INTEGER, Math.floor(field.maximum ?? Infinity))
  }
  return field.type === 'boolean' || (field.minimum ?? -Infinity) <= (field.maximum ?? Infinity)
}

function makeQuestion(key: string, field: Field, choices: Choice[] | undefined) {
  const multiple = field.type === 'array'
  const titles = choices?.map((choice) => display(choice.title) || display(choice.const) || '(empty option)')
  // 和本地 ask-user 一样直接展示选项；只有重名时加编号，确保答案可无歧义解码
  const needsNumbers = titles && (new Set(titles).size !== titles.length || (multiple && titles.includes('None of the above')))
  const labels = field.type === 'boolean' ? ['Yes', 'No'] : needsNumbers ? titles.map((label, i) => `${i + 1}. ${label}`) : titles
  const labelFor = (value: unknown) => labels?.[choices?.findIndex((choice) => choice.const === value) ?? -1]
  const initial = field.default
  let initialAnswer: Answer | undefined

  if (valid(field, choices, initial)) {
    if (Array.isArray(initial)) initialAnswer = initial.flatMap((value) => labelFor(value) ?? [])
    else if (typeof initial === 'boolean') initialAnswer = initial ? 'Yes' : 'No'
    else initialAnswer = labels ? labelFor(initial) : String(initial)
  }

  function decode(answer: Answer): ElicitationContentValue | undefined {
    let value: unknown = invalid
    if (field.type === 'boolean') value = answer === 'Yes' ? true : answer === 'No' ? false : invalid
    else if (Array.isArray(answer)) {
      if (multiple && answer.every((item) => labels?.includes(item))) {
        value = [...new Set(answer.map((item) => choices![labels!.indexOf(item)]!.const))]
      }
    }
    else if (labels) value = choices?.[labels.indexOf(answer)]?.const
    else if (field.type === 'string') value = answer
    else if (field.type === 'integer') {
      if (/^[+-]?\d+$/.test(answer.trim())) value = Number(answer)
    }
    else if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(answer.trim())) value = Number(answer)
    return valid(field, choices, value) ? value : undefined
  }

  const question: OneQuestion = {
    question: `${fieldLabel(key, field)}${field.description ? `\n${display(field.description)}` : ''}`,
    options: labels,
    multiple,
    allowCustomAnswer: !labels,
    initialAnswer,
    validate: (answer) => decode(answer) === undefined ? 'Invalid answer for this field.' : undefined,
  }
  return { question, decode }
}

function valid(field: Field, choices: Choice[] | undefined, value: unknown): value is ElicitationContentValue {
  switch (field.type) {
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value) && value.length === new Set(value).size
        && value.length >= (field.minItems ?? 0) && value.length <= (field.maxItems ?? Infinity)
        && value.every((item) => choices?.some((choice) => choice.const === item))
    case 'string': {
      if (typeof value !== 'string' || (choices && !choices.some((choice) => choice.const === value))) return false
      const length = Array.from(value).length
      return length >= (field.minLength ?? 0) && length <= (field.maxLength ?? Infinity) && matchesFormat(value, field.format)
    }
    default:
      return typeof value === 'number' && Number.isFinite(value) && (field.type !== 'integer' || Number.isSafeInteger(value))
        && value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity)
  }
}

function matchesFormat(value: string, format: string | null | undefined): boolean {
  if (format === 'email') return /^[^@\s]+@[^@\s]+$/.test(value)
  if (format === 'uri') return URL.canParse(value)
  if (format !== 'date' && format !== 'date-time') return true

  const date = value.slice(0, 10)
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date)
  if (format === 'date') return validDate && value === date
  return validDate && /^.{10}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))
}

function fieldLabel(key: string, field: Field) {
  return display(field.title || key)
}

function display(text: string, limit = 500) {
  const safe = text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
  return safe.length > limit ? `${safe.slice(0, limit - 1)}…` : safe
}
