import type { CreateElicitationResponse, ElicitationContentValue, ElicitationFormMode } from '@agentclientprotocol/sdk'
import { ElicitationPropertySchema as Property, MultiSelectItems } from '@agentclientprotocol/sdk'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { resolveEditorSupport } from '../ask-user/autocomplete'
import type { Answer, OneQuestion, QuestionOption } from '../ask-user/dialog'
import { NONE_OF_THE_ABOVE } from '../ask-user/dialog'
import { askWithDialogs } from '../ask-user/fallback'
import { AskUserQuestionnaire, type QuestionnaireResult } from '../ask-user/questionnaire'
import { abortable } from './connection'
import { isArr, isBool, isNum, isStr } from '../../lib/is'

export const elicitationCancelled: CreateElicitationResponse = { action: 'cancel' }
const invalid = Symbol('invalid elicitation answer')

/** 整张 ACP 表单共用一次 ask-user 问卷交互 */
export async function elicit(
  request: ElicitationFormMode & { message: string },
  agentId: string,
  ctx: ExtensionContext | undefined,
  signal: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (signal.aborted || !ctx?.hasUI) return elicitationCancelled
  const schema = request.requestedSchema
  const properties = Object.entries(schema.properties ?? {})
  const required = new Set(schema.required ?? [])

  const entries = properties.flatMap(([key, raw]) => {
    const field = supportedField(raw)
    if (!field) return []
    const choices = fieldChoices(field)
    return feasible(field, choices) ? [{ key, field, choices }] : []
  })
  const title = `${display(agentId, 80)} · ${display(request.message, 160)}`

  try {
    if (entries.length !== properties.length || [...required].some((key) => !Object.hasOwn(schema.properties ?? {}, key))) {
      const decline = 'Decline form'
      const reply = await ctx.ui.select(`${title}\nThis form contains unsupported or unsatisfiable constraints.`, [decline], { signal })
      return !signal.aborted && reply === decline ? { action: 'decline' } : elicitationCancelled
    }

    const companions = pairCompanions(entries, required)
    const paired = new Set([...companions.values()].map(({ key }) => key))
    const fields = entries.filter(({ key }) => !paired.has(key))
    const questions = fields.map((entry) => makeQuestion(entry, required.has(entry.key), companions.get(entry.key)))
    const optional = new Set(fields.flatMap(({ key }, i) => required.has(key) ? [] : [i]))
    const result = await collect(ctx, title, questions.map((item) => item.question), {
      optional,
      labels: fields.map(({ key, field }) => fieldLabel(key, field)),
    }, signal)

    if (signal.aborted) return elicitationCancelled
    if (result.status === 'declined') return { action: 'decline' }
    if (result.status !== 'completed') return elicitationCancelled
    const values = new Map<string, ElicitationContentValue>()

    for (const { index, answer } of result.answers) {
      for (const [key, value] of Object.entries(questions[index]?.decode(answer) ?? {})) values.set(key, value)
    }
    if ([...required].some((key) => !values.has(key))) return elicitationCancelled
    return { action: 'accept', content: Object.fromEntries(values) }
  }
  catch { /* UI 关闭或回合已中止 */ }
  return elicitationCancelled
}

/** TUI 用带审阅的完整问卷；RPC 等只有基础对话框的宿主逐题降级 */
async function collect(
  ctx: ExtensionContext,
  title: string,
  questions: OneQuestion[],
  review: { optional: ReadonlySet<number>; labels: string[] },
  signal: AbortSignal,
): Promise<QuestionnaireResult> {
  if (ctx.mode !== 'tui') return askWithDialogs(ctx.ui, questions, { signal, heading: title, optional: review.optional })
  const editorSupport = resolveEditorSupport(ctx)
  return abortable(() =>
    ctx.ui.custom<QuestionnaireResult>(
      (tui, theme, kb, done) =>
        new AskUserQuestionnaire({ tui, theme, kb, done, signal, ...editorSupport, questions, review: { heading: title, ...review } }),
      { blocked: { kind: 'question', message: title } },
    ), signal)
}

function supportedField(field: Parameters<typeof Property.isString>[0]) {
  // 不在 Pi 主线程执行 agent 提供的正则，也不猜测扩展字段的语义
  if (Property.isString(field) && field.pattern == null) return field
  if (Property.isBoolean(field) || Property.isNumber(field) || Property.isInteger(field)) return field
  if (Property.isArray(field) && (MultiSelectItems.isTitled(field.items) || MultiSelectItems.isString(field.items))) return field
}

type Field = NonNullable<ReturnType<typeof supportedField>>
type Choice = { const: string; title: string; description?: string | null }
type Entry = { key: string; field: Field; choices: Choice[] | undefined }

/** agy 用 `<key>_other`，omp/Tern 用 `<key>__other`：选择题后的自由文本伴随字段 */
const COMPANION_KEY = /^(.+?)_{1,2}other$/

/**
 * 把「其他（自己填）」伴随字段并入对应选择题，用户在同一题里直接输入
 *
 * 只合并非必填、无选项的字符串字段，且父字段必须是单选或多选；其余情况仍按独立题处理
 */
function pairCompanions(entries: Entry[], required: ReadonlySet<string>): Map<string, Entry> {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]))
  const pairs = new Map<string, Entry>()
  for (const entry of entries) {
    const parentKey = COMPANION_KEY.exec(entry.key)?.[1]
    const parent = parentKey === undefined ? undefined : byKey.get(parentKey)
    if (!parent?.choices || pairs.has(parent.key)) continue
    if (entry.field.type !== 'string' || entry.choices || required.has(entry.key)) continue
    pairs.set(parent.key, entry)
  }
  return pairs
}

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

function makeQuestion({ key, field, choices }: Entry, isRequired: boolean, companion: Entry | undefined) {
  const multiple = field.type === 'array'
  const titles = choices?.map((choice) => display(choice.title) || display(choice.const) || '(empty option)')
  // 答案按下标解码；重名时加编号只为让用户分得清选项
  const needsNumbers = titles && (new Set(titles).size !== titles.length || (multiple && titles.includes(NONE_OF_THE_ABOVE)))
  const options: QuestionOption[] | undefined = field.type === 'boolean'
    ? [{ label: 'Yes' }, { label: 'No' }]
    : titles?.map((title, i) => {
      const description = choices![i]!.description
      return { label: needsNumbers ? `${i + 1}. ${title}` : title, ...(description && { description: display(description) }) }
    })
  const indexOf = (value: unknown) => choices?.findIndex((choice) => choice.const === value) ?? -1
  const initial = field.default
  let initialAnswer: Answer | undefined

  if (valid(field, choices, initial)) {
    if (isArr(initial)) initialAnswer = { selected: initial.map(indexOf).filter((i) => i >= 0).sort((a, b) => a - b) }
    else if (isBool(initial)) initialAnswer = { selected: [initial ? 0 : 1] }
    else if (choices) initialAnswer = { selected: [indexOf(initial)].filter((i) => i >= 0) }
    else initialAnswer = { selected: [], custom: String(initial) }
  }
  const companionDefault = companion?.field.default
  if (companion && isStr(companionDefault) && companionDefault && valid(companion.field, undefined, companionDefault)) {
    initialAnswer = { selected: multiple ? initialAnswer?.selected ?? [] : [], custom: companionDefault }
  }

  /** 本题对应的表单字段值；伴随字段写回自己的 key，无效时返回 undefined */
  function decode(answer: Answer): Record<string, ElicitationContentValue> | undefined {
    const content: Record<string, ElicitationContentValue> = {}
    if (companion && answer.custom !== undefined) {
      if (!valid(companion.field, undefined, answer.custom)) return
      content[companion.key] = answer.custom
      // 单选题的自定义文本替代选项，父字段留空；父字段必填时不能只填文本
      if (!multiple) return isRequired ? undefined : content
    }

    let value: unknown = invalid
    const text = answer.custom ?? ''
    if (field.type === 'boolean') value = answer.selected[0] === 0 ? true : answer.selected[0] === 1 ? false : invalid
    else if (multiple) value = [...new Set(answer.selected.map((i) => choices?.[i]?.const))]
    else if (choices) value = answer.selected.length === 1 ? choices[answer.selected[0]!]?.const : invalid
    else if (field.type === 'string') value = text
    else if (field.type === 'integer') {
      if (/^[+-]?\d+$/.test(text.trim())) value = Number(text)
    }
    else if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim())) value = Number(text)
    if (!valid(field, choices, value)) return
    content[key] = value
    return content
  }

  const question: OneQuestion = {
    question: `${fieldLabel(key, field)}${field.description ? `\n${display(field.description)}` : ''}`,
    options,
    multiple,
    allowCustomAnswer: !options || companion !== undefined,
    ...(companion && { placeholder: companionPlaceholder(companion.field) }),
    initialAnswer,
    validate: (answer) => decode(answer) === undefined ? 'Invalid answer for this field.' : undefined,
  }
  return { question, decode }
}

/** agy 生成的提示只是重复题干，此时交给问卷的默认文案 */
function companionPlaceholder(field: Field): string | undefined {
  const hint = field.description?.trim()
  if (!hint || hint.startsWith('Optional free-form answer to:')) return
  return display(hint)
}

function valid(field: Field, choices: Choice[] | undefined, value: unknown): value is ElicitationContentValue {
  switch (field.type) {
    case 'boolean':
      return isBool(value)
    case 'array':
      return isArr(value) && value.length === new Set(value).size
        && value.length >= (field.minItems ?? 0) && value.length <= (field.maxItems ?? Infinity)
        && value.every((item) => choices?.some((choice) => choice.const === item))
    case 'string': {
      if (!isStr(value) || (choices && !choices.some((choice) => choice.const === value))) return false
      const length = Array.from(value).length
      return length >= (field.minLength ?? 0) && length <= (field.maxLength ?? Infinity) && matchesFormat(value, field.format)
    }
    default:
      return isNum(value) && Number.isFinite(value) && (field.type !== 'integer' || Number.isSafeInteger(value))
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
