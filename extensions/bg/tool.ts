import { StringEnum } from '@earendil-works/pi-ai'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Text, truncateToWidth } from '@earendil-works/pi-tui'
import { Type } from 'typebox'
import { plainText } from './logs'
import { isActive, type TaskRegistry } from './registry'
import { checkLabel, renderOutput, taskLine, taskList, taskOutput } from './renderer'
import { isBool } from '../../lib/is'

const parameters = Type.Object({
  action: StringEnum(['run', 'status', 'logs', 'update', 'kill'] as const),
  command: Type.Optional(Type.String({ description: 'Shell command for run.' })),
  id: Type.Optional(Type.String({ description: 'Task ID or unique prefix. Omit for all statuses.', minLength: 1 })),
  name: Type.Optional(Type.String({ description: 'Optional label for run.' })),
  autoCheck: Type.Optional(Type.Boolean({
    description: 'Wake periodically to check progress. Defaults to true for run; disable for servers and watchers. Required for update.',
  })),
  timeoutSeconds: Type.Optional(Type.Integer({ description: 'Time limit for run, in seconds. Omit for no timeout.', minimum: 1 })),
  lines: Type.Optional(Type.Integer({ description: 'Recent log lines (default 100).', minimum: 1, maximum: 2000 })),
})

/** 所有模型操作使用同一个入口，不向模型暴露进程句柄或任意日志路径 */
export function createBgTool(getRegistry: () => TaskRegistry): ToolDefinition<typeof parameters> {
  return {
    name: 'bg',
    label: 'Background tasks',
    description: 'Run background shell tasks in this Pi window, check status, read logs, update autoCheck or stop a task.',
    promptSnippet: 'Manage background shell tasks.',
    promptGuidelines: [
      'Use bg for long builds, tests and servers. Use bash for short commands.',
      'Tasks you start wake you on completion. Do not poll or sleep to wait; read logs only when needed.',
    ],
    parameters,
    async execute(_callId, args, signal, _update, ctx) {
      signal?.throwIfAborted()
      const registry = getRegistry()
      let text: string
      if (args.action === 'run') {
        if (ctx.mode === 'print' || ctx.mode === 'json') throw new Error('Background tasks require a persistent Pi session. Use bash instead.')
        if (!args.command) throw new Error('run requires a command.')
        const task = registry.start({ ...args, command: args.command, source: 'agent' })
        text = `Started ${task.id} · ${task.name}${checkLabel(task)}\nLog: ${task.log.file}`
      }
      else if (args.action === 'status') {
        text = args.id === undefined ? taskList(registry.list()) : taskLine(registry.resolve(args.id))
      }
      else if (args.action === 'logs') {
        const task = registry.resolve(args.id)
        // 读取前就已结束才算看过最终输出；运行中读日志仍保留完成通知
        const finished = !isActive(task.state)
        text = await taskOutput(task, args.lines ?? 100)
        if (finished) registry.markAgentSeen(task)
      }
      else if (args.action === 'update') {
        if (!isBool(args.autoCheck)) throw new Error('update requires autoCheck: true or false.')
        if (args.command !== undefined || args.name !== undefined || args.timeoutSeconds !== undefined || args.lines !== undefined) {
          throw new Error('update only supports changing autoCheck.')
        }
        text = taskLine(registry.setAutoCheck(args.id, args.autoCheck))
      }
      else if (args.action === 'kill') {
        const task = registry.resolve(args.id)
        await registry.stop(task, { agentInitiated: true })
        text = taskLine(task)
      }
      else throw new Error('Unknown background task action.')
      return { content: [{ type: 'text', text }], details: { action: args.action } }
    },
    renderCall(args, theme) {
      const label = plainText(String(args.command ?? args.id ?? '')).replace(/\s+/g, ' ')
      const title = plainText(`bg ${args.action ?? ''}`)
      return new Text(`${theme.fg('toolTitle', title)} ${theme.fg('dim', truncateToWidth(label, 100))}`, 0, 0)
    },
    renderResult(result, { expanded }, theme) {
      const text = result.content.find((part) => part.type === 'text')?.text ?? ''
      return renderOutput(text, expanded, theme)
    },
  }
}
