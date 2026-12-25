import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { createBgCommand } from './command'
import { loadConfig } from './config'
import { plainText } from './logs'
import { TaskRegistry } from './registry'
import { type CompletionItem, formatCompletionMessage, progressLine, renderCompletions, summarize, taskBadge, taskLine } from './renderer'
import { createBgTool } from './tool'
import { isArr } from '../../lib/is'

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
  pi.registerMessageRenderer<CompletionPayload>(FINISHED, (message, { expanded }, theme) => {
    return renderCompletions(readCompletions(message.details), expanded, theme)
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
        const { text, spans } = summarize(registry.list())
        pi.events.emit('statusline:status-tone', { key: STATUS_KEY, spans: spans.length ? spans : undefined })
        ctx.ui.setStatus(STATUS_KEY, text ? `/bg · ${text}` : undefined)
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
      completed(tasks, target) {
        if (target === 'user') {
          for (const task of tasks) {
            ctx.ui.notify(taskLine(task), task.state.status === 'failed' ? 'error' : 'info')
          }
          return
        }
        const items: CompletionItem[] = tasks.map((task) => ({
          status: task.state.status,
          summary: taskLine(task),
          file: task.log.file,
        }))
        pi.sendMessage<CompletionItem[]>({
          customType: FINISHED,
          display: true,
          content: formatCompletionMessage(tasks),
          details: items,
        }, { deliverAs: 'followUp', triggerTurn: target === 'agent' })
      },
      warn(message) {
        ctx.ui.notify(`Background tasks: ${message}`, 'warning')
      },
    })
    current = registry
  })

  pi.on('agent_settled', ({ aborted }) => {
    current?.flushNotifications(aborted ? 'context' : 'agent')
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

// 兼容旧会话日志中已持久化的单对象 details
type CompletionPayload = CompletionItem | CompletionItem[]

function readCompletions(details: CompletionPayload | undefined): CompletionItem[] {
  if (!details) return []
  return isArr(details) ? details : [details]
}
