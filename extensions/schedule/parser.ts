/**
 * 时间与调度规则解析层（底层由 croner 负责 cron 校验、时区与下次触发计算）
 *
 * - 支持人类直觉短语（5m / +20m / in 2h / at 18:00 / tomorrow 09:00 / daily 09:00 / weekdays 09:30 / weekly mon,wed 10:00 / monthly 1 09:00）
 * - 支持标准 5/6 位 cron 表达式与 @hourly/@daily/@weekly/@monthly/@yearly 宏
 * - 统一提供下次触发计算、未来 N 次预览、人类可读描述与 /schedule 命令行参数拆分
 */
import { Cron, CronPattern } from 'croner'
import type { ScheduledJob, ScheduleKind, ScheduleSpec } from './types'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** 固定间隔上限（24 天；长周期应使用 cron） */
export const MAX_INTERVAL_MS = 24 * DAY_MS

const UNIT_MS: Record<string, number> = {
  s: SECOND_MS,
  m: MINUTE_MS,
  h: HOUR_MS,
  d: DAY_MS,
}

const WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
}

const CRON_NICKNAMES = new Set([
  '@yearly',
  '@annually',
  '@monthly',
  '@weekly',
  '@daily',
  '@midnight',
  '@hourly',
])

const DURATION_FULL_RE = /^(?:\d+[smhd])+$/i
const DURATION_PART_RE = /(\d+)([smhd])/gi
const CLOCK_RE = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i

/** 解析持续时长文本（如 "5m"、"1h30m"、"45s"），非法返回 undefined */
export function parseDurationMs(text: string): number | undefined {
  const trimmed = text.trim()
  if (!trimmed || !DURATION_FULL_RE.test(trimmed)) return undefined

  let total = 0
  DURATION_PART_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = DURATION_PART_RE.exec(trimmed)) !== null) {
    const amount = Number(match[1])
    const unit = match[2]!.toLowerCase()
    if (!Number.isSafeInteger(amount) || amount <= 0) return undefined
    total += amount * UNIT_MS[unit]!
  }

  return total > 0 && Number.isSafeInteger(total) ? total : undefined
}

/** 格式化毫秒时长为紧凑人类文本（如 "45s"、"5m"、"1h30m"、"2d"） */
export function formatDuration(ms: number): string {
  const clamped = Math.max(0, Math.round(ms))
  if (clamped < MINUTE_MS) return `${Math.max(1, Math.round(clamped / SECOND_MS))}s`

  const days = Math.floor(clamped / DAY_MS)
  const hours = Math.floor((clamped % DAY_MS) / HOUR_MS)
  const minutes = Math.floor((clamped % HOUR_MS) / MINUTE_MS)
  const seconds = Math.floor((clamped % MINUTE_MS) / SECOND_MS)

  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (parts.length === 0 || (days === 0 && hours === 0 && seconds > 0)) parts.push(`${seconds}s`)
  return parts.slice(0, 2).join('')
}

/** 格式化倒计时（如 "in 5m"、"in 45s"、"due"、"in 1h30m"；>= 1 分钟省略秒避免状态栏跳动） */
export function formatCountdown(targetMs: number, now: number = Date.now()): string {
  const diff = targetMs - now
  if (diff <= 0) return 'due'
  if (diff < MINUTE_MS) return `in ${Math.max(1, Math.ceil(diff / SECOND_MS))}s`
  const roundedMinMs = Math.ceil(diff / MINUTE_MS) * MINUTE_MS
  return `in ${formatDuration(roundedMinMs)}`
}

/** 格式化本地或指定时区的日期时间（精确到秒，如 "2026-12-18 09:30:15" 或 "12-18 (Fri) 09:30:15"） */
export function formatDateTime(
  epochMs: number,
  options: { timezone?: string; compact?: boolean } = {},
): string {
  const date = new Date(epochMs)
  const tz = options.timezone || undefined
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)

  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ''
  const year = get('year')
  const month = get('month')
  const day = get('day')
  const weekday = get('weekday')
  const hour = get('hour')
  const minute = get('minute')
  const second = get('second')

  return options.compact
    ? `${month}-${day} (${weekday}) ${hour}:${minute}:${second}`
    : `${year}-${month}-${day} ${hour}:${minute}:${second}`
}

/** 校验并解析调度输入字符串为结构化 ScheduleSpec */
export function parseScheduleSpec(
  input: string,
  options: ParseScheduleOptions = {},
): ParseScheduleResult {
  const raw = input.trim()
  if (!raw) return { ok: false, error: 'Schedule cannot be empty.' }

  const now = options.now ?? Date.now()
  const minIntervalMs = options.minIntervalMs ?? 10_000
  const timezone = normalizeTimezone(options.timezone ?? options.defaultTimezone)
  if (timezone.error) return { ok: false, error: timezone.error }
  const tz = timezone.value

  const explicit = options.explicitKind
  const lower = raw.toLowerCase()

  // 1. 相对延迟一次性："+20m" / "in 20m" / "once 20m" / explicitKind='once' 时的裸时长
  if (raw.startsWith('+')) {
    if (explicit && explicit !== 'once') {
      return { ok: false, error: `Relative delay "${raw}" is a one-shot schedule, not "${explicit}".` }
    }
    return parseDelay(raw.slice(1), raw, now)
  }

  const inMatch = /^(?:in|once)\s+(.+)$/i.exec(raw)
  if (inMatch) {
    if (explicit && explicit !== 'once') {
      return { ok: false, error: `"${raw}" is a one-shot schedule, not "${explicit}".` }
    }
    return parseOnceTarget(inMatch[1]!.trim(), raw, now)
  }

  // 2. 指定时刻一次性："at HH:MM" / "tomorrow [at] HH:MM" / ISO 日期时间
  const atMatch = /^at\s+(\S+)$/i.exec(raw)
  if (atMatch) {
    if (explicit && explicit !== 'once') {
      return { ok: false, error: `"${raw}" is a one-shot schedule, not "${explicit}".` }
    }
    return parseClockOnce(atMatch[1]!, false, raw, now)
  }

  const tomorrowMatch = /^tomorrow(?:\s+at)?\s+(\S+)$/i.exec(raw)
  if (tomorrowMatch) {
    if (explicit && explicit !== 'once') {
      return { ok: false, error: `"${raw}" is a one-shot schedule, not "${explicit}".` }
    }
    return parseClockOnce(tomorrowMatch[1]!, true, raw, now)
  }

  if (ISO_DATETIME_RE.test(raw)) {
    if (explicit && explicit !== 'once') {
      return { ok: false, error: `Timestamp "${raw}" is a one-shot schedule, not "${explicit}".` }
    }
    return parseIsoOnce(raw, raw, now)
  }

  if (explicit === 'once' && CLOCK_RE.test(raw)) {
    return parseClockOnce(raw, false, raw, now)
  }

  // 3. 固定间隔："every 15m" 或裸时长 "5m"
  const everyMatch = /^every\s+(\S+)$/i.exec(raw)
  if (everyMatch) {
    if (explicit && explicit !== 'interval') {
      return { ok: false, error: `"${raw}" is an interval schedule, not "${explicit}".` }
    }
    return buildIntervalSpec(everyMatch[1]!, raw, minIntervalMs)
  }

  if (DURATION_FULL_RE.test(raw)) {
    if (explicit === 'once') return parseDelay(raw, raw, now)
    if (explicit && explicit !== 'interval') {
      return { ok: false, error: `Duration "${raw}" is an interval schedule, not "${explicit}".` }
    }
    return buildIntervalSpec(raw, raw, minIntervalMs)
  }

  // 4. 人类日历短语 → 编译为标准 5 位 cron，由 croner 统一校验
  const shorthandCron = compileCalendarShorthand(raw)
  if (shorthandCron) {
    if (explicit && explicit !== 'cron') {
      return { ok: false, error: `"${raw}" compiles to a cron schedule, not "${explicit}".` }
    }
    if ('error' in shorthandCron) return { ok: false, error: shorthandCron.error }
    return buildCronSpec(shorthandCron.expression, raw, tz, now, minIntervalMs)
  }

  // 5. Cron 宏（@daily 等）或 5/6 位 cron 表达式
  if (CRON_NICKNAMES.has(lower) || looksLikeCron(raw)) {
    if (explicit && explicit !== 'cron') {
      return { ok: false, error: `Cron expression "${raw}" does not match kind "${explicit}".` }
    }
    return buildCronSpec(raw, raw, tz, now, minIntervalMs)
  }

  return {
    ok: false,
    error: `Unrecognized schedule "${raw}". Try: 5m, +20m, at 18:00, daily 09:00, weekdays 09:30, or "*/15 * * * *".`,
  }
}

/** 计算调度规格在 afterMs 之后的下一次触发时间戳（epoch ms） */
export function computeNextRunAt(spec: ScheduleSpec, afterMs: number): number | null {
  switch (spec.kind) {
    case 'once':
      return spec.runAt > afterMs ? spec.runAt : null
    case 'interval':
      return afterMs + spec.intervalMs
    case 'cron': {
      const job = createCronEvaluator(spec.expression, spec.timezone)
      const next = job.nextRun(new Date(afterMs))
      return next ? next.getTime() : null
    }
  }
}

/** 预览未来 count 次触发时间戳（用于工具回执与弹窗实时预览） */
export function previewNextRuns(spec: ScheduleSpec, count: number, afterMs: number = Date.now()): number[] {
  if (count <= 0) return []
  switch (spec.kind) {
    case 'once':
      return spec.runAt > afterMs ? [spec.runAt] : []
    case 'interval':
      return Array.from({ length: count }, (_, idx) => afterMs + spec.intervalMs * (idx + 1))
    case 'cron': {
      const job = createCronEvaluator(spec.expression, spec.timezone)
      return job.nextRuns(count, new Date(afterMs)).map((d) => d.getTime())
    }
  }
}

/** 以实际排定的首个时间为准，积压只展示一次，并遵守剩余次数和截止时间 */
export function previewJobRuns(job: ScheduledJob, now: number, count = 3): number[] {
  if (job.status !== 'active' || job.nextRunAt === null || count <= 0) return []
  const remaining = job.maxRuns === undefined ? count : Math.min(count, job.maxRuns - job.runCount)
  const deadline = job.expiresAt ?? Infinity
  if (remaining <= 0 || Math.max(now, job.nextRunAt) >= deadline) return []
  const later = previewNextRuns(job.spec, remaining - 1, Math.max(now, job.nextRunAt))
  return [job.nextRunAt, ...later.filter((time) => time < deadline)]
}

/** 将调度规格反译为人类可读摘要 */
export function describeSchedule(spec: ScheduleSpec): string {
  switch (spec.kind) {
    case 'interval':
      return `Every ${formatDuration(spec.intervalMs)}`
    case 'once':
      return `Once at ${formatDateTime(spec.runAt)}`
    case 'cron': {
      try {
        const job = createCronEvaluator(spec.expression, spec.timezone)
        const text = (job.describe() ?? spec.expression).replace(/\.$/, '')
        return spec.timezone ? `${text} [${spec.timezone}]` : text
      }
      catch {
        return spec.expression
      }
    }
  }
}

/**
 * 解析 /schedule 命令参数：
 * - 空参数 → 打开交互管理面板
 * - 已知管理子命令（list / pause / resume / run / del / clear / widget / help）
 * - 本地确定性快捷创建（0 Token）：支持时长、一次性时刻、人类日历短语、引号/裸 5/6 位 cron，以及可选 @file:<path>
 * - 其余非规范自然语言 → 返回 fallback_nl（策略 A：转交当前 Agent 翻译）
 */
export function parseCommandInput(
  rawArgs: string,
  options: ParseScheduleOptions = {},
): ParsedCommandInput {
  const trimmed = rawArgs.trim()
  if (!trimmed) return { action: 'panel' }

  const [firstRaw, ...restTokens] = splitHeadTokens(trimmed)
  const first = firstRaw!.toLowerCase()
  const rest = trimmed.slice(firstRaw!.length).trim()

  if (first === 'help' || first === '?') return { action: 'help' }

  if (first === 'list' || first === 'ls') {
    const includeInactive = restTokens[0]?.toLowerCase() === 'all'
    return { action: 'list', includeInactive }
  }

  if (first === 'pause') {
    return rest ? { action: 'pause', id: rest } : { action: 'error', message: 'Usage: /schedule pause <id>' }
  }

  if (first === 'resume') {
    return rest ? { action: 'resume', id: rest } : { action: 'error', message: 'Usage: /schedule resume <id>' }
  }

  if (first === 'run') {
    return rest ? { action: 'run', id: rest } : { action: 'error', message: 'Usage: /schedule run <id>' }
  }

  if (first === 'del' || first === 'delete' || first === 'rm' || first === 'cancel') {
    return rest ? { action: 'delete', id: rest } : { action: 'error', message: 'Usage: /schedule del <id>' }
  }

  if (first === 'clear') {
    const includeActive = rest.toLowerCase() === 'all'
    return { action: 'clear', includeActive }
  }

  if (first === 'widget') {
    const sub = rest.toLowerCase()
    if (!sub || sub === 'toggle') return { action: 'widget', mode: 'toggle' }
    if (sub === 'on' || sub === 'compact') return { action: 'widget', mode: 'compact' }
    if (sub === 'off') return { action: 'widget', mode: 'off' }
    return { action: 'error', message: 'Usage: /schedule widget [on|off|toggle]' }
  }

  // 尝试本地解析快捷创建语法
  const extracted = extractScheduleAndPayload(trimmed)
  if (extracted) {
    const specResult = parseScheduleSpec(extracted.scheduleText, options)
    if (!specResult.ok) {
      return { action: 'error', message: specResult.error }
    }
    const { prompt, taskFile } = splitPayloadTaskFile(extracted.payload)
    if (!prompt && !taskFile) {
      return { action: 'error', message: 'Provide a task prompt or @file:<path> after the schedule.' }
    }
    return {
      action: 'create',
      spec: specResult.spec,
      prompt,
      taskFile,
    }
  }

  // 未命中任何已知快捷前缀 → 交由策略 A（自然语言兜底）
  return { action: 'fallback_nl', rawInput: trimmed }
}

/** 从载荷中提取可选的 @file:<path> 或 --file <path> 引用 */
export function splitPayloadTaskFile(payload: string): { prompt: string; taskFile?: string } {
  const trimmed = payload.trim()
  if (!trimmed) return { prompt: '' }

  const atFile = /^@file:(\S+)(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (atFile) {
    return { taskFile: atFile[1]!, prompt: (atFile[2] ?? '').trim() }
  }

  const flagFile = /^--file\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (flagFile) {
    return { taskFile: flagFile[1]!, prompt: (flagFile[2] ?? '').trim() }
  }

  return { prompt: trimmed }
}

/** 创建暂停态 croner 求值器（不启动内部 timer，由 Scheduler 统一管理生命周期） */
function createCronEvaluator(expression: string, timezone?: string): Cron {
  return new Cron(expression, {
    paused: true,
    timezone: timezone || undefined,
    mode: '5-or-6-parts',
  })
}

function buildIntervalSpec(durationText: string, raw: string, minIntervalMs: number): ParseScheduleResult {
  const ms = parseDurationMs(durationText)
  if (ms === undefined) {
    return { ok: false, error: `Invalid interval "${durationText}". Example: 30s, 5m, 1h30m.` }
  }
  if (ms < minIntervalMs) {
    return {
      ok: false,
      error: `Interval ${formatDuration(ms)} is below the minimum (${formatDuration(minIntervalMs)}).`,
    }
  }
  if (ms > MAX_INTERVAL_MS) {
    return {
      ok: false,
      error: `Interval ${formatDuration(ms)} exceeds maximum (${formatDuration(MAX_INTERVAL_MS)}). Use a cron expression instead.`,
    }
  }
  return { ok: true, spec: { kind: 'interval', intervalMs: ms, raw } }
}

/** 相邻秒、分钟、小时之间的最小间隔。跨字段时扣除低位字段在同一周期内覆盖的时间 */
function shortestDailyGap(pattern: CronPattern): number {
  let span = 0
  let shortest = Infinity
  for (const [field, unit] of [[pattern.second, SECOND_MS], [pattern.minute, MINUTE_MS], [pattern.hour, HOUR_MS]] as const) {
    const slots = field.flatMap((enabled, i) => enabled ? [i * unit] : [])
    for (let i = 1; i < slots.length; i++) {
      shortest = Math.min(shortest, slots[i]! - slots[i - 1]! - span)
    }
    if (slots.length) span += slots.at(-1)! - slots[0]!
  }
  // 每日及连续工作日的最后一个时隙还要和次日第一个时隙比较
  // 限定具体日期或第 N 个星期时，由实际到期检查约束，不把互不相邻的日期误判成连续两天
  const weekdays = pattern.dayOfWeek
  const weekdayRule = pattern.pattern.split(/\s+/).at(-1) ?? ''
  const adjacentDays = weekdays.some((enabled, day) => enabled && weekdays[(day + 1) % weekdays.length])
  if (pattern.starDOM && !/[#L]/i.test(weekdayRule) && adjacentDays) {
    shortest = Math.min(shortest, DAY_MS - span)
  }
  return shortest
}

function buildCronSpec(
  expression: string,
  raw: string,
  timezone: string | undefined,
  now: number,
  minIntervalMs: number,
): ParseScheduleResult {
  let runs: Date[]
  let gap: number
  try {
    const job = createCronEvaluator(expression, timezone)
    runs = job.nextRuns(2, new Date(now))
    gap = shortestDailyGap(new CronPattern(expression, timezone, { mode: '5-or-6-parts' }))
  }
  catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `Invalid cron expression "${raw}": ${detail}` }
  }

  if (runs.length === 0) {
    return { ok: false, error: `Cron expression "${raw}" has no upcoming run time (impossible date).` }
  }

  if (runs.length === 2) gap = Math.min(gap, runs[1]!.getTime() - runs[0]!.getTime())
  if (gap < minIntervalMs) {
    return {
      ok: false,
      error: `Cron "${raw}" has a gap of ${formatDuration(gap)}, below minimum interval (${formatDuration(minIntervalMs)}).`,
    }
  }

  return {
    ok: true,
    spec: {
      kind: 'cron',
      expression: expression.trim(),
      timezone,
      raw,
    },
  }
}

function parseDelay(duration: string, raw: string, now: number): ParseScheduleResult {
  const ms = parseDurationMs(duration)
  if (ms === undefined || !Number.isFinite(new Date(now + ms).getTime())) {
    return { ok: false, error: `Invalid relative delay "${raw}". Example: +20m, +1h30m.` }
  }
  return { ok: true, spec: { kind: 'once', runAt: now + ms, raw } }
}

function parseOnceTarget(target: string, raw: string, now: number): ParseScheduleResult {
  if (target.startsWith('+')) return parseDelay(target.slice(1), raw, now)
  if (DURATION_FULL_RE.test(target)) return parseDelay(target, raw, now)

  const atMatch = /^at\s+(\S+)$/i.exec(target)
  if (atMatch) return parseClockOnce(atMatch[1]!, false, raw, now)

  const tomorrowMatch = /^tomorrow(?:\s+at)?\s+(\S+)$/i.exec(target)
  if (tomorrowMatch) return parseClockOnce(tomorrowMatch[1]!, true, raw, now)

  if (CLOCK_RE.test(target)) return parseClockOnce(target, false, raw, now)

  if (ISO_DATETIME_RE.test(target)) return parseIsoOnce(target, raw, now)

  return { ok: false, error: `Invalid one-shot time "${target}". Try: +20m, at 18:00, tomorrow 09:00, or ISO timestamp.` }
}

function parseClockOnce(clockText: string, forceTomorrow: boolean, raw: string, now: number): ParseScheduleResult {
  const match = CLOCK_RE.exec(clockText.trim())
  if (!match) return { ok: false, error: `Invalid clock time "${clockText}". Use HH:MM or HH:MM:SS (24-hour, e.g. 09:30 or 18:00:30).` }

  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] !== undefined ? Number(match[3]) : 0
  const target = new Date(now)
  target.setHours(hour, minute, second, 0)

  if (forceTomorrow) {
    target.setDate(target.getDate() + 1)
  }
  else if (target.getTime() <= now) {
    target.setDate(target.getDate() + 1)
  }

  return { ok: true, spec: { kind: 'once', runAt: target.getTime(), raw } }
}

function parseIsoOnce(isoText: string, raw: string, now: number): ParseScheduleResult {
  const normalized = isoText.replace(' ', 'T')
  const ts = Date.parse(normalized)
  if (!Number.isFinite(ts)) {
    return { ok: false, error: `Invalid timestamp "${isoText}".` }
  }
  if (ts <= now - 1000) {
    return { ok: false, error: `Scheduled time "${isoText}" is in the past.` }
  }
  return { ok: true, spec: { kind: 'once', runAt: ts, raw } }
}

function compileCalendarShorthand(raw: string): { expression: string } | { error: string } | undefined {
  const lower = raw.toLowerCase()

  if (lower === 'hourly') return { expression: '0 * * * *' }

  const hourlyMin = /^hourly\s+:([0-5]?\d)$/i.exec(raw)
  if (hourlyMin) return { expression: `${Number(hourlyMin[1])} * * * *` }

  const daily = /^daily\s+(\S+)$/i.exec(raw)
  if (daily) {
    const clock = CLOCK_RE.exec(daily[1]!)
    if (!clock) return { error: `Invalid time "${daily[1]}" in daily schedule. Use HH:MM or HH:MM:SS (e.g. daily 09:00).` }
    return { expression: formatClockCron(clock, '* * *') }
  }

  const weekdays = /^weekdays\s+(\S+)$/i.exec(raw)
  if (weekdays) {
    const clock = CLOCK_RE.exec(weekdays[1]!)
    if (!clock) return { error: `Invalid time "${weekdays[1]}" in weekdays schedule. Use HH:MM or HH:MM:SS (e.g. weekdays 09:30).` }
    return { expression: formatClockCron(clock, '* * 1-5') }
  }

  const weekends = /^weekends\s+(\S+)$/i.exec(raw)
  if (weekends) {
    const clock = CLOCK_RE.exec(weekends[1]!)
    if (!clock) return { error: `Invalid time "${weekends[1]}" in weekends schedule. Use HH:MM or HH:MM:SS (e.g. weekends 10:00).` }
    return { expression: formatClockCron(clock, '* * 0,6') }
  }

  const weekly = /^weekly\s+(\S+)\s+(\S+)$/i.exec(raw)
  if (weekly) {
    const days = parseWeekdayList(weekly[1]!)
    if (!days) return { error: `Invalid weekday "${weekly[1]}". Example: mon, mon,wed,fri, mon-fri.` }
    const clock = CLOCK_RE.exec(weekly[2]!)
    if (!clock) return { error: `Invalid time "${weekly[2]}" in weekly schedule. Use HH:MM or HH:MM:SS.` }
    return { expression: formatClockCron(clock, `* * ${days}`) }
  }

  const monthly = /^monthly\s+(\d{1,2})\s+(\S+)$/i.exec(raw)
  if (monthly) {
    const day = Number(monthly[1])
    if (day < 1 || day > 31) return { error: `Invalid day of month "${monthly[1]}". Must be 1..31.` }
    const clock = CLOCK_RE.exec(monthly[2]!)
    if (!clock) return { error: `Invalid time "${monthly[2]}" in monthly schedule. Use HH:MM or HH:MM:SS.` }
    return { expression: formatClockCron(clock, `${day} * *`) }
  }

  return undefined
}

function formatClockCron(clock: RegExpExecArray, tail: string): string {
  const hour = Number(clock[1])
  const minute = Number(clock[2])
  if (clock[3] !== undefined) {
    return `${Number(clock[3])} ${minute} ${hour} ${tail}`
  }
  return `${minute} ${hour} ${tail}`
}

function parseWeekdayList(raw: string): string | undefined {
  const parts = raw.split(',').filter(Boolean)
  if (parts.length === 0) return undefined

  const normalized: string[] = []
  for (const part of parts) {
    if (part.includes('-')) {
      const [startRaw, endRaw, extra] = part.split('-')
      if (extra !== undefined || !startRaw || !endRaw) return undefined
      const start = WEEKDAY_MAP[startRaw.toLowerCase()]
      const end = WEEKDAY_MAP[endRaw.toLowerCase()]
      if (start === undefined || end === undefined || start > end) return undefined
      normalized.push(`${start}-${end}`)
    }
    else {
      const num = WEEKDAY_MAP[part.toLowerCase()]
      if (num === undefined) return undefined
      normalized.push(String(num))
    }
  }
  return normalized.join(',')
}

function looksLikeCron(raw: string): boolean {
  const fields = raw.trim().split(/\s+/)
  return fields.length === 5 || fields.length === 6
}

function normalizeTimezone(tz?: string): { value?: string; error?: string } {
  if (!tz || !tz.trim()) return { value: undefined }
  const trimmed = tz.trim()
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed })
    return { value: trimmed }
  }
  catch {
    return { error: `Unknown IANA timezone "${trimmed}".` }
  }
}

function splitHeadTokens(input: string): string[] {
  return input.split(/\s+/)
}

/**
 * 从 /schedule 参数文本里抽取「时间片段 + 任务载荷」；
 * 仅在命中已知快捷语法或显式 :: 分隔符时返回，否则返回 undefined 交由自然语言兜底
 */
function extractScheduleAndPayload(trimmed: string): { scheduleText: string; payload: string } | undefined {
  // 1. 显式分隔符 "::"，如 `weekdays 09:30 :: check PRs` 或 `*/5 * * * * :: run tests`
  const sepIdx = trimmed.indexOf('::')
  if (sepIdx > 0) {
    return {
      scheduleText: unquote(trimmed.slice(0, sepIdx).trim()),
      payload: trimmed.slice(sepIdx + 2).trim(),
    }
  }

  // 2. 引号包裹的时间片段，如 `"*/15 9-18 * * 1-5" check build`
  const quoted = /^(['"])([^'"]+)\1(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (quoted) {
    return {
      scheduleText: quoted[2]!.trim(),
      payload: (quoted[3] ?? '').trim(),
    }
  }

  // 3. 多词快捷语法
  const multiPatterns: RegExp[] = [
    /^(every\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(in\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(once\s+tomorrow(?:\s+at)?\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(once\s+at\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(once\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(tomorrow(?:\s+at)?\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(at\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(hourly\s+:\S+)(?:\s+([\s\S]*))?$/i,
    /^(hourly)(?:\s+([\s\S]*))?$/i,
    /^(daily\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(weekdays\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(weekends\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(weekly\s+\S+\s+\S+)(?:\s+([\s\S]*))?$/i,
    /^(monthly\s+\S+\s+\S+)(?:\s+([\s\S]*))?$/i,
  ]

  for (const re of multiPatterns) {
    const match = re.exec(trimmed)
    if (match) {
      return {
        scheduleText: match[1]!.trim(),
        payload: (match[2] ?? '').trim(),
      }
    }
  }

  // 4. 单词快捷语法：+20m / 5m / @daily / ISO 时间戳
  const single = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (single) {
    const head = single[1]!
    const rest = (single[2] ?? '').trim()
    if (
      head.startsWith('+')
      || DURATION_FULL_RE.test(head)
      || CRON_NICKNAMES.has(head.toLowerCase())
      || ISO_DATETIME_RE.test(head)
    ) {
      return { scheduleText: head, payload: rest }
    }
  }

  // 先试带秒的完整表达式，避免把星期字段当成 prompt；数字开头的任务可用 :: 明确边界
  if (/^[\d*?]/.test(trimmed)) {
    for (const count of [6, 5]) {
      const match = new RegExp(`^((?:\\S+\\s+){${count - 1}}\\S+)(?:\\s+([\\s\\S]*))?$`).exec(trimmed)
      if (!match) continue
      const candidate = match[1]!
      try {
        createCronEvaluator(candidate)
        return { scheduleText: candidate, payload: (match[2] ?? '').trim() }
      }
      catch { /* 尝试较短的表达式或交给自然语言解析 */ }
    }
  }

  return undefined
}

function unquote(text: string): string {
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('\'') && text.endsWith('\''))) {
    return text.slice(1, -1).trim()
  }
  return text
}

/** parseScheduleSpec 选项 */
export interface ParseScheduleOptions {
  /** 基准时间戳（epoch ms），默认 Date.now() */
  now?: number
  /** 最小触发间隔（ms） */
  minIntervalMs?: number
  /** 默认 IANA 时区 */
  defaultTimezone?: string
  /** 显式覆盖的 IANA 时区 */
  timezone?: string
  /** 显式指定的调度类型（用于工具结构化参数校验） */
  explicitKind?: ScheduleKind
}

/** parseScheduleSpec 返回值 */
export type ParseScheduleResult =
  | { ok: true; spec: ScheduleSpec }
  | { ok: false; error: string }

/** /schedule 命令输入拆分结果 */
export type ParsedCommandInput =
  | { action: 'panel' }
  | { action: 'help' }
  | { action: 'list'; includeInactive: boolean }
  | { action: 'pause'; id: string }
  | { action: 'resume'; id: string }
  | { action: 'run'; id: string }
  | { action: 'delete'; id: string }
  | { action: 'clear'; includeActive: boolean }
  | { action: 'widget'; mode: 'compact' | 'off' | 'toggle' }
  | { action: 'create'; spec: ScheduleSpec; prompt: string; taskFile?: string }
  | { action: 'fallback_nl'; rawInput: string }
  | { action: 'error'; message: string }
