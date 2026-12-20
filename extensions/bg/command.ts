import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import type { AutocompleteItem } from '@earendil-works/pi-tui'
import { openPanel } from './panel'
import { isActive, type TaskRegistry } from './registry'
import { taskLine, taskList, taskOutput } from './renderer'

const actions = [
  { value: 'list', label: 'list', description: 'List tasks in this window' },
  { value: 'logs ', label: 'logs <id>', description: 'Open task output' },
  { value: 'update ', label: 'update <id> autoCheck on|off', description: 'Enable or disable periodic agent checks' },
  { value: 'kill ', label: 'kill <id>', description: 'Stop a running task' },
  { value: 'clear', label: 'clear', description: 'Hide finished tasks; keep logs and pending notifications' },
  { value: '-- ', label: '-- <command>', description: 'Run a command that starts with a reserved word' },
]

/** 只解析本扩展的子命令；可执行部分保留引号、换行和管道，交给 Shell 自己解析 */
export function createBgCommand(getRegistry: () => TaskRegistry) {
  return {
    description: 'Open background tasks or run a command: /bg [command | list | logs | update | kill | clear]',
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const update = /^update\s+(\S+)\s+(.*)$/.exec(prefix)
      if (update) {
        return ['autoCheck on', 'autoCheck off']
          .filter((label) => label.startsWith(update[2]))
          .map((label) => ({ value: `update ${update[1]} ${label}`, label }))
      }
      const target = /^(logs|kill|update)\s+(\S*)$/.exec(prefix)
      if (!target) return actions.filter((item) => item.value.startsWith(prefix))
      return getRegistry().list()
        .filter((item) => (target[1] === 'logs' || item.state.status === 'running') && item.id.startsWith(target[2]))
        .map((item) => ({ value: `${target[1]} ${item.id}`, label: item.id, description: item.name }))
    },

    async handler(args: string, ctx: ExtensionCommandContext) {
      try {
        const registry = getRegistry()
        const input = args.trim()
        const action = input.split(/\s+/, 1)[0]
        const rest = input.slice(action.length).trim()

        switch (action) {
          case '':
            if (ctx.mode === 'tui') return await openPanel(ctx, registry)
            return ctx.ui.notify(taskList(registry.list()), 'info')
          case 'list':
            return ctx.ui.notify(taskList(registry.list()), 'info')
          case 'logs': {
            const task = registry.resolve(rest)
            if (ctx.mode === 'tui') return await openPanel(ctx, registry, task)
            ctx.ui.notify(await taskOutput(task, 100), 'info')
            registry.markSeen(task)
            return
          }
          case 'update': {
            const match = /^(\S+)\s+autoCheck\s+(on|off)$/.exec(rest)
            if (!match) throw new Error('Usage: /bg update <id> autoCheck on|off')
            const task = registry.setAutoCheck(match[1], match[2] === 'on')
            return ctx.ui.notify(taskLine(task), 'info')
          }
          case 'kill': {
            const task = registry.resolve(rest)
            if (!isActive(task.state)) return ctx.ui.notify(taskLine(task), 'info')
            if (await ctx.ui.confirm('Stop background task?', `${task.id} · ${task.name}`)) await registry.stop(task)
            return
          }
          case 'clear':
            if (rest) throw new Error('Usage: /bg clear')
            return ctx.ui.notify(`Cleared ${registry.clear()} finished tasks from the list. Logs and pending notifications kept.`, 'info')
          case 'help':
            return ctx.ui.notify(
              ['/bg <command> — Start in the background', ...actions.map((item) => `/bg ${item.label} — ${item.description}`)].join('\n'),
              'info',
            )
          default: {
            const task = registry.start({ command: action === '--' ? rest : input, source: 'user' })
            ctx.ui.notify(`Started ${task.id} · ${task.name}`, 'info')
          }
        }
      }
      catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error')
      }
    },
  }
}
