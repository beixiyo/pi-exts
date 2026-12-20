import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { type Component, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import {
  foldChevron,
  foldHeaderAccent,
  foldHeaderRail,
  foldListRail,
  foldStatusGlyph,
  paintFullWidthBar,
  paintPaddedFoldBar,
  resolveBgAnsi,
} from '../../lib/fold-bar'
import { toolIconsEnabled } from '../../lib/tool-icons'
import { plainText } from './logs'
import { isActive, type Task } from './registry'

const MAX_FAILED_PREVIEWS = 3

const badges = {
  running: ['◌', 'accent'],
  stopping: ['◌', 'warning'],
  completed: ['✓', 'success'],
  failed: ['✗', 'error'],
  stopped: ['■', 'muted'],
} as const satisfies Record<Task['state']['status'], [string, ThemeColor]>

/** 运行中始终显示，完成后只提示尚未查看的结果 */
export function summarize(tasks: Task[]) {
  let running = 0
  let failed = 0
  let done = 0
  let stopped = 0
  for (const { state } of tasks) {
    if (isActive(state)) running++
    else if (state.visibility === 'unread') {
      if (state.status === 'failed') failed++
      else if (state.status === 'stopped') stopped++
      else done++
    }
  }
  const parts: string[] = []
  const spans: Array<{ target: string; tone: 'warning' | 'error' | 'success' }> = []
  const push = (count: number, label: string, tone?: 'warning' | 'error' | 'success') => {
    if (!count) return
    const part = `${count} ${label}`
    parts.push(part)
    if (tone) spans.push({ target: part, tone })
  }
  push(running, 'running', 'warning')
  push(failed, 'failed', 'error')
  push(done, 'done', 'success')
  push(stopped, 'stopped')
  return { text: parts.join(' · '), spans }
}

export function elapsed(task: Task) {
  const end = isActive(task.state) ? Date.now() : task.state.endedAt
  return duration(end - task.startedAt)
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function taskStatus({ state }: Task) {
  if (isActive(state)) return state.status
  if (state.reason) return `${state.status}: ${plainText(state.reason).replace(/\s+/g, ' ')}`
  if (state.status === 'failed' && state.exitCode !== null) return `failed (exit ${state.exitCode})`
  return state.status
}

export function checkLabel({ state }: Task) {
  if (state.status !== 'running') return ''
  return ` · autoCheck ${state.nextCheckAt === undefined ? 'off' : 'on'}`
}

export function taskLine(task: Task) {
  return `${task.id} · ${task.name} · ${taskStatus(task)} · ${elapsed(task)}${checkLabel(task)}`
}

/** 只汇报耗时和输出时间，不主动把日志内容带入上下文 */
export function progressLine(task: Task) {
  const last = task.log.lastOutputAt
  const output = last === undefined ? 'no output yet' : `last output ${duration(Date.now() - last)} ago`
  return `${task.id} · ${task.name} · running for ${elapsed(task)} · ${output}`
}

export function taskBadge(theme: Theme, state: Task['state']['status'], label?: string) {
  const [icon, tone] = badges[state]
  return theme.fg(tone, label ? `${icon} ${label}` : icon)
}

export function taskList(tasks: Task[]) {
  return tasks.length ? tasks.map(taskLine).join('\n') : 'No background tasks.'
}

export async function taskOutput(task: Task, lines: number) {
  const { text, truncated } = await task.log.tail(lines)
  const heading = `${taskLine(task)}\nLog: ${task.log.file}`
  return `${heading}\n${truncated ? '[Earlier output omitted]\n' : ''}${text || '(no output)'}`
}

/** 收起时仍保留日志末尾，避免把真正的报错折掉 */
export function renderOutput(text: string, expanded: boolean, theme: Theme) {
  const rows = plainText(text).split('\n')
  if (expanded || rows.length <= 6) return new Text(rows.join('\n'), 0, 0)
  const preview = rows.slice(-5).map((line) => truncateToWidth(line, 160))
  return new Text([theme.fg('dim', `${rows[0]} · …`), ...preview].join('\n'), 0, 0)
}

/** 构造发给模型的完成通知正文：单条保持简洁，多条合并为一份清单 */
export function formatCompletionMessage(tasks: Task[]) {
  const entries = tasks.map((task) => `Background task ${taskLine(task)}\nLog: ${task.log.file}`)
  if (tasks.length === 1) return entries[0]
  const counts = countFinished(tasks)
  const parts = [
    counts.done && `${counts.done} completed`,
    counts.failed && `${counts.failed} failed`,
    counts.stopped && `${counts.stopped} stopped`,
  ].filter(Boolean).join(', ')
  return `${tasks.length} background tasks finished (${parts}).\n${entries.join('\n')}`
}

/** 渲染结束通知：单条保持轻量徽标，多条对齐 tool-group 全宽折叠条与导轨抽屉样式 */
export function renderCompletions(items: readonly CompletionItem[], expanded: boolean, theme: Theme): Component | undefined {
  if (!items.length) return undefined
  if (items.length === 1) {
    const item = items[0]!
    const title = taskBadge(theme, item.status, plainText(item.summary))
    const file = expanded ? `\n${theme.fg('dim', plainText(item.file))}` : ''
    return new Text(title + file, 0, 0)
  }

  const showIcons = toolIconsEnabled()
  const counts = countFinished(items.map((item) => ({ state: { status: item.status } })))
  const failedItems = items.filter((item) => item.status === 'failed')
  const status = counts.failed > 0 ? 'error' : 'ok'
  const sep = theme.fg('dim', ' · ')

  return {
    invalidate() {},
    render(width: number): string[] {
      if (width <= 0) return []
      const headerBg = resolveBgAnsi(theme, { kind: 'token', token: counts.failed > 0 ? 'toolErrorBg' : 'selectedBg' })
      const errorBg = resolveBgAnsi(theme, { kind: 'token', token: 'toolErrorBg' })
      const listBg = resolveBgAnsi(theme, { kind: 'token', token: 'customMessageBg' })
      const rail = foldHeaderRail(foldHeaderAccent(status), theme)
      const arrow = foldChevron(expanded, showIcons, theme)
      const icon = foldStatusGlyph(status, theme)
      const title = theme.fg(counts.failed > 0 ? 'error' : 'toolTitle', theme.bold(`${items.length} bg tasks`))
      const breakdown = [
        counts.failed && theme.fg('error', `${counts.failed} failed`),
        counts.done && theme.fg('success', `${counts.done} done`),
        counts.stopped && theme.fg('muted', `${counts.stopped} stopped`),
      ].filter(Boolean).join(sep)
      const headerContent = truncateToWidth(
        `${rail} ${arrow} ${icon} ${title}${breakdown ? `${sep}${breakdown}` : ''}`,
        Math.max(1, width - 1),
      )

      if (!expanded) {
        const hasPreview = failedItems.length > 0
        const lines = paintPaddedFoldBar(headerContent, width, headerBg, {
          rail,
          paddingTop: 1,
          paddingBottom: hasPreview ? 0 : 1,
        })
        if (!hasPreview) return lines
        const errRail = theme.fg('error', '│')
        for (const item of failedItems.slice(0, MAX_FAILED_PREVIEWS)) {
          const row = `${errRail}  ${taskBadge(theme, item.status, plainText(item.summary))}`
          lines.push(paintFullWidthBar(truncateToWidth(row, Math.max(1, width - 1)), width, errorBg))
        }
        const hidden = failedItems.length - MAX_FAILED_PREVIEWS
        if (hidden > 0) {
          lines.push(paintFullWidthBar(`${errRail}  ${theme.fg('dim', `… +${hidden} more failed`)}`, width, errorBg))
        }
        lines.push(paintFullWidthBar(errRail, width, errorBg))
        return lines
      }

      const listRail = foldListRail(theme)
      const lines = paintPaddedFoldBar(headerContent, width, headerBg, {
        rail,
        paddingTop: 1,
        paddingBottom: 0,
      })
      const append = (indent: string, content: string) => {
        const prefix = listRail + indent
        const available = width - visibleWidth(prefix)
        if (available <= 0) return
        for (const row of wrapTextWithAnsi(content, available)) {
          lines.push(paintFullWidthBar(prefix + row, width, listBg))
        }
      }
      for (const item of items) {
        append('  ', taskBadge(theme, item.status, plainText(item.summary)))
        append('    ', theme.fg('dim', plainText(item.file)))
      }
      lines.push(paintFullWidthBar(listRail, width, listBg))
      return lines
    },
  }
}

function countFinished(items: readonly { state: { status: Task['state']['status'] } }[]) {
  let done = 0
  let failed = 0
  let stopped = 0
  for (const { state } of items) {
    if (state.status === 'failed') failed++
    else if (state.status === 'stopped') stopped++
    else done++
  }
  return { done, failed, stopped }
}

export interface CompletionItem {
  status: Task['state']['status']
  summary: string
  file: string
}
