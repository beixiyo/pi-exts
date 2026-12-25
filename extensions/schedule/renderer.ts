/**
 * schedule 扩展渲染层：定时唤醒消息卡片、footer 状态摘要与紧凑 widget
 */
import type { MessageRenderer, MessageRenderOptions, Theme } from '@earendil-works/pi-coding-agent'
import { Box, Text, truncateToWidth } from '@earendil-works/pi-tui'
import { describeSchedule, formatCountdown, formatDateTime, previewJobRuns } from './parser'
import type { ScheduledJob, ScheduleTriggerDetails } from './types'
import { isStr } from '../../lib/is'

type CustomMessage<T> = Parameters<MessageRenderer<T>>[0]

/** 定时唤醒自定义消息 customType */
export const TRIGGER_MESSAGE_TYPE = 'schedule-trigger'

/** /schedule 自然语言兜底（策略 A）转交 Agent 的自定义消息 customType */
export const NL_FALLBACK_MESSAGE_TYPE = 'schedule-nl'

/** 渲染聊天记录中的定时唤醒卡片（与用户输入清晰区分） */
export function renderTriggerMessage(
  message: CustomMessage<ScheduleTriggerDetails>,
  options: MessageRenderOptions,
  theme: Theme,
): Box {
  const details = message.details
  const box = new Box(1, 0)

  if (!details) {
    const fallback = isStr(message.content) ? message.content : 'Scheduled task triggered'
    box.addChild(new Text(theme.fg('accent', `⏱ ${fallback}`), 0, 0))
    return box
  }

  const timeText = formatDateTime(details.triggeredAt, { compact: true })
  const badge = details.manual ? ' · manual' : ''
  const header = `${theme.fg('accent', theme.bold(`⏱ Scheduled · ${details.jobName}`))} ${theme.fg('dim', `#${details.runNumber} · ${timeText}${badge}`)}`
  box.addChild(new Text(header, 0, 0))

  const metaParts = [details.scheduleLabel]
  if (details.taskFile) metaParts.push(`file: ${details.taskFile}`)
  box.addChild(new Text(theme.fg('dim', `  ${metaParts.join(' · ')}`), 0, 0))

  const body = details.prompt.trim()
  if (body) {
    const displayBody = options.expanded
      ? body
      : body.split(/\r?\n/, 1)[0]!.trim()
    box.addChild(new Text(`  ${displayBody}`, 0, 0))
  }

  return box
}

/** 渲染自然语言转交 Agent 的低调提示条 */
export function renderNlFallbackMessage(
  message: CustomMessage<{ rawInput?: string }>,
  _options: MessageRenderOptions,
  theme: Theme,
): Box {
  const raw = message.details?.rawInput?.trim()
  const box = new Box(1, 0)
  box.addChild(
    new Text(
      `${theme.fg('accent', '⏱ /schedule')} ${theme.fg('dim', raw ? `→ ${raw}` : 'parsing schedule request…')}`,
      0,
      0,
    ),
  )
  return box
}

/** 到期但被门控暂缓时的等待原因 */
export type ScheduleDeferReason = 'typing' | 'waiting'

function formatDueLabel(deferReason?: ScheduleDeferReason): string {
  if (deferReason === 'typing') return 'due (typing)'
  if (deferReason === 'waiting') return 'due (waiting)'
  return 'due'
}

/** 生成 footer/statusline 状态摘要（纯文本无 ANSI，便于 statusline 统一配色）；无活跃任务返回 undefined */
export function formatStatusText(
  jobs: ScheduledJob[],
  now: number = Date.now(),
  commandName: string | false = 'schedule',
  options: { deferReason?: ScheduleDeferReason } = {},
): string | undefined {
  const active = jobs
    .filter((job) => job.status === 'active' && job.nextRunAt !== null)
    .sort((a, b) => a.nextRunAt! - b.nextRunAt!)

  if (active.length === 0) return undefined
  const next = active[0]!
  const countLabel = active.length === 1 ? '1 job' : `${active.length} jobs`
  const name = next.name.length > 18 ? `${next.name.slice(0, 17)}…` : next.name
  const manageHint = commandName ? ` · /${commandName}` : ''
  const isDue = next.nextRunAt! <= now
  if (isDue) {
    return `⏱ ${countLabel} · ${name} ${formatDueLabel(options.deferReason)}${manageHint}`
  }
  return `⏱ ${countLabel} · next ${name} ${formatCountdown(next.nextRunAt!, now)}${manageHint}`
}

/** 生成输入框下方紧凑 widget 文本行；无活跃任务返回 undefined 以自动隐藏 */
export function formatWidgetLines(
  jobs: ScheduledJob[],
  now: number = Date.now(),
  theme?: Theme,
  maxItems = 3,
  commandName: string | false = 'schedule',
  options: { deferReason?: ScheduleDeferReason } = {},
): string[] | undefined {
  const active = jobs
    .filter((job) => job.status === 'active' && job.nextRunAt !== null)
    .sort((a, b) => a.nextRunAt! - b.nextRunAt!)

  if (active.length === 0) return undefined

  const accent = (text: string) => theme ? theme.fg('accent', text) : text
  const warning = (text: string) => theme ? theme.fg('warning', text) : text
  const dim = (text: string) => theme ? theme.fg('dim', text) : text

  const hasDue = active.some((job) => job.nextRunAt! <= now)
  const titlePainter = hasDue ? warning : accent
  const manageHint = commandName
    ? ` ${dim('· ')}${accent(`/${commandName}`)}${dim(' to manage')}`
    : ''
  const lines: string[] = [
    `${titlePainter(`⏱ Schedules (${active.length})`)}${manageHint}`,
  ]

  for (const job of active.slice(0, maxItems)) {
    const isDue = job.nextRunAt! <= now
    const countdown = isDue ? formatDueLabel(options.deferReason) : formatCountdown(job.nextRunAt!, now)
    const sched = describeSchedule(job.spec)
    const dot = isDue ? warning('●') : '●'
    const timeBadge = isDue ? warning(countdown) : accent(countdown)
    const row = `  ${dot} ${job.name}  ${dim(sched)}  ${timeBadge}`
    lines.push(truncateToWidth(row, 110))
  }

  if (active.length > maxItems) {
    lines.push(dim(`  … and ${active.length - maxItems} more`))
  }

  return lines
}

/** 生成单条任务的可读详情文本（供工具结果与 /schedule list 共用） */
export function formatJobLine(
  job: ScheduledJob,
  now: number = Date.now(),
  options: { includeHistory?: boolean } = {},
): string {
  const icon = statusIcon(job.status)
  const sched = describeSchedule(job.spec)
  const nextText = job.status === 'active' && job.nextRunAt !== null
    ? `${formatCountdown(job.nextRunAt, now)} (${formatDateTime(job.nextRunAt, { compact: true })})`
    : job.status
  const tags: string[] = []
  if (job.maxRuns) tags.push(`${job.runCount}/${job.maxRuns} runs`)
  else if (job.runCount > 0) tags.push(job.runCount === 1 ? '1 run' : `${job.runCount} runs`)
  if (job.taskFile) tags.push(`file:${job.taskFile}`)

  const preview = (job.prompt || (job.taskFile ? `check ${job.taskFile}` : '')).split(/\r?\n/, 1)[0]!.trim()
  const lines = [
    `${icon} ${job.id}  ${job.name}${tags.length ? `  [${tags.join(', ')}]` : ''}`,
    `    ${sched} · next: ${nextText}`,
  ]
  if (preview) lines.push(`    task: ${preview}`)

  if (options.includeHistory && job.history.length > 0) {
    const recent = job.history.slice(-5).map((item) => {
      const at = formatDateTime(item.triggeredAt, { compact: true })
      return `${at} ${item.outcome}${item.note ? ` (${item.note})` : ''}`
    }).join(' | ')
    lines.push(`    history: ${recent}`)
  }

  return lines.join('\n')
}

/** 格式化任务创建/更新后的确认回执（始终附带人话翻译与未来触发时间预览） */
export function formatJobReceipt(
  verb: string,
  job: ScheduledJob,
  now: number = Date.now(),
): string {
  const tz = job.spec.kind === 'cron' ? job.spec.timezone : undefined
  const human = describeSchedule(job.spec)
  const upcoming = previewJobRuns(job, now)
    .map((ts) => formatDateTime(ts, { timezone: tz, compact: true }))

  const lines = [
    `${verb} schedule "${job.name}" (${job.id})`,
    `Schedule: ${human}${job.spec.kind === 'cron' ? ` (${job.spec.expression})` : ''}`,
  ]

  if (job.expiresAt) lines.push(`Expires: ${formatDateTime(job.expiresAt, { compact: true })}`)
  if (job.maxRuns) lines.push(`Max runs: ${job.maxRuns}`)
  if (upcoming.length > 0) {
    lines.push(`Upcoming: ${upcoming.join(' · ')}`)
  }
  if (job.taskFile) lines.push(`Task file: ${job.taskFile}`)
  if (job.prompt) lines.push(`Prompt: ${job.prompt}`)

  return lines.join('\n')
}

/** 任务状态图标 */
export function statusIcon(status: ScheduledJob['status']): string {
  switch (status) {
    case 'active':
      return '●'
    case 'paused':
      return '◐'
    case 'completed':
      return '✓'
    case 'expired':
      return '✕'
  }
}
