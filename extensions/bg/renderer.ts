import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { Text, truncateToWidth } from '@earendil-works/pi-tui'
import { plainText } from './logs'
import { isActive, type Task } from './registry'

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
    else if (!state.seen) {
      if (state.status === 'failed') failed++
      else if (state.status === 'stopped') stopped++
      else done++
    }
  }
  const failure = failed ? `${failed} failed` : undefined
  const text = [running && `${running} running`, failure, done && `${done} done`, stopped && `${stopped} stopped`]
    .filter(Boolean).join(' · ')
  const tone = failed ? 'error' : running ? 'accent' : stopped ? 'warning' : done ? 'success' : undefined
  return { text, tone, target: failure }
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
