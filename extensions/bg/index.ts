import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { createBgCommand } from './command'
import { loadConfig } from './config'
import { plainText } from './logs'
import { type Task, TaskRegistry } from './registry'
import { progressLine, summarize, taskBadge, taskLine } from './renderer'
import { createBgTool } from './tool'

const CHECK = 'pi-exts:bg-check'
const FINISHED = 'pi-exts:bg-finished'
const STATUS_KEY = 'bg'

/** 当前 Pi 实例内的后台 Shell 任务。进度检查与结束通知独立 */
export default function bg(pi: ExtensionAPI) {
  const config = loadConfig()
  if (!config.enabled) return

  let current: TaskRegistry | undefined
  function getRegistry() {
    if (!current) throw new Error('Background tasks are unavailable outside an active session.')
    return current
  }

  pi.registerCommand('bg', createBgCommand(getRegistry))
  pi.registerTool(createBgTool(getRegistry))
  pi.registerMessageRenderer<string[]>(CHECK, ({ details }, { expanded }, theme) => {
    if (!details?.length) return undefined
    const summary = expanded || details.length === 1 ? details.join('\n') : `${details.length} running tasks`
    return new Text(taskBadge(theme, 'running', `Check · ${plainText(summary)}`), 0, 0)
  })
  pi.registerMessageRenderer<Completion>(FINISHED, (message, { expanded }, theme) => {
    const result = message.details
    if (!result) return undefined
    const title = taskBadge(theme, result.status, plainText(result.summary))
    const file = expanded ? `\n${theme.fg('dim', plainText(result.file))}` : ''
    return new Text(title + file, 0, 0)
  })

  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode === 'print' || ctx.mode === 'json') {
      pi.setActiveTools(pi.getActiveTools().filter((name) => name !== 'bg'))
      return
    }
    const { shellPath, shellCommandPrefix } = pi.getSettings()
    const registry: TaskRegistry = new TaskRegistry({
      config,
      shell: { cwd: ctx.cwd, shellPath, shellCommandPrefix },
      changed() {
        if (!config.showStatus || !ctx.hasUI || current !== registry) return
        const { text, tone, target } = summarize(registry.list())
        pi.events.emit('statusline:status-tone', { key: STATUS_KEY, tone, target })
        ctx.ui.setStatus(STATUS_KEY, text ? `bg · ${text}` : undefined)
      },
      canCheck: () => current === registry && ctx.isIdle() && !ctx.hasPendingMessages(),
      check(tasks) {
        const lines = tasks.map(progressLine)
        pi.sendMessage({
          customType: CHECK,
          display: true,
          content: `Background progress check. Review these running tasks; silence alone does not mean a task is stuck.\n${lines.join('\n')}`,
          details: lines,
        }, { deliverAs: 'followUp', triggerTurn: true })
      },
      completed(task, source) {
        const status = task.state.status
        const summary = taskLine(task)
        if (source === 'user') {
          ctx.ui.notify(summary, status === 'failed' ? 'error' : 'info')
          return
        }
        pi.sendMessage<Completion>({
          customType: FINISHED,
          display: true,
          content: `Background task ${summary}\nLog: ${task.log.file}`,
          details: { status, summary, file: task.log.file },
        }, { deliverAs: 'followUp', triggerTurn: true })
      },
      warn(message) {
        ctx.ui.notify(`Background tasks: ${message}`, 'warning')
      },
    })
    current = registry
  })

  pi.on('session_shutdown', async (_event, ctx) => {
    const registry = current
    current = undefined
    const stopped = registry?.shutdown()
    if (config.showStatus && ctx.hasUI) {
      pi.events.emit('statusline:status-tone', { key: STATUS_KEY, tone: undefined })
      ctx.ui.setStatus(STATUS_KEY, undefined)
    }
    await stopped
  })
}

interface Completion {
  status: Task['state']['status']
  summary: string
  file: string
}
