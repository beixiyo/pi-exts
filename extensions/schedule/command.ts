/**
 * /schedule 斜杠命令：补全模板、本地快捷语法解析（0 Token）与自然语言兜底（策略 A：转交当前 Agent）
 */
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import type { AutocompleteItem } from '@earendil-works/pi-tui'
import { openSchedulePanel } from './panel'
import { formatDateTime, parseCommandInput } from './parser'
import { formatJobLine, formatJobReceipt, NL_FALLBACK_MESSAGE_TYPE } from './renderer'
import type { ScheduleEngine } from './scheduler'
import type { ScheduleConfig, ScheduleWidgetMode } from './types'

const ROOT_COMPLETIONS: AutocompleteItem[] = [
  { value: '5m ', label: '5m <task>', description: 'Every 5 minutes' },
  { value: '15m ', label: '15m <task>', description: 'Every 15 minutes' },
  { value: '1h ', label: '1h <task>', description: 'Every hour' },
  { value: '+20m ', label: '+20m <task>', description: 'One-shot in 20 minutes' },
  { value: 'at 18:00 ', label: 'at 18:00 <task>', description: 'One-shot today/next at 18:00' },
  { value: 'daily 09:00 ', label: 'daily 09:00 <task>', description: 'Every day at 09:00' },
  { value: 'weekdays 09:30 ', label: 'weekdays 09:30 <task>', description: 'Mon-Fri at 09:30' },
  { value: 'weekly mon 09:00 ', label: 'weekly mon 09:00 <task>', description: 'Every Monday at 09:00' },
  { value: 'list', label: 'list [all]', description: 'List scheduled tasks' },
  { value: 'pause ', label: 'pause <id>', description: 'Pause a scheduled task' },
  { value: 'resume ', label: 'resume <id>', description: 'Resume a paused task' },
  { value: 'run ', label: 'run <id>', description: 'Trigger a task immediately' },
  { value: 'del ', label: 'del <id>', description: 'Delete a scheduled task' },
  { value: 'clear', label: 'clear [all]', description: 'Clean up finished tasks (or all)' },
  { value: 'widget ', label: 'widget [on|off|toggle]', description: 'Toggle below-editor schedule widget' },
  { value: 'help', label: 'help', description: 'Show /schedule syntax examples' },
]

const JOB_TARGET_ACTIONS = new Set(['pause', 'resume', 'run', 'del', 'delete', 'rm', 'cancel'])

/** 构造 /schedule 命令配置（供 index.ts 注册） */
export function createScheduleCommand(
  engine: ScheduleEngine,
  config: ScheduleConfig,
  deps: ScheduleCommandDeps,
) {
  const commandLabel = config.commandName === false ? 'schedule' : config.commandName

  return {
    description: 'Manage scheduled tasks or create one (/schedule [5m|+20m|daily 09:00|natural language])',

    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      if (engine.disabledReason) return null
      const trimmedStart = prefix.trimStart()
      const spaceIdx = trimmedStart.indexOf(' ')

      // 对 pause/resume/run/del 补全具体任务 ID 与名称
      if (spaceIdx > 0) {
        const sub = trimmedStart.slice(0, spaceIdx).toLowerCase()
        const tail = trimmedStart.slice(spaceIdx + 1).trimStart().toLowerCase()
        if (JOB_TARGET_ACTIONS.has(sub)) {
          const matches = engine.listJobs({ includeInactive: true })
            .filter((job) =>
              !tail
              || job.id.toLowerCase().startsWith(tail)
              || job.name.toLowerCase().includes(tail)
            )
            .map((job) => ({
              value: `${sub} ${job.id}`,
              label: `${job.id} (${job.name})`,
              description: job.status,
            }))
          return matches.length > 0 ? matches : null
        }
        if (sub === 'widget') {
          const modes = ['on', 'off', 'toggle'].filter((m) => m.startsWith(tail))
          return modes.length > 0 ? modes.map((m) => ({ value: `widget ${m}`, label: m })) : null
        }
        return null
      }

      const lower = trimmedStart.toLowerCase()
      const matches = ROOT_COMPLETIONS.filter((item) => item.value.toLowerCase().startsWith(lower) || item.label.toLowerCase().startsWith(lower))
      return matches.length > 0 ? matches : null
    },

    async handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
      if (engine.disabledReason) {
        ctx.ui.notify(engine.disabledReason, 'warning')
        return
      }
      const now = deps.now()
      const parsed = parseCommandInput(args, {
        now,
        minIntervalMs: config.minIntervalMs,
        defaultTimezone: config.timezone,
      })

      switch (parsed.action) {
        case 'panel': {
          if (ctx.hasUI && ctx.mode === 'tui') {
            await openSchedulePanel(ctx, engine, config, deps.now)
            return
          }
          notifyJobList(ctx, engine, true, now)
          return
        }

        case 'help': {
          ctx.ui.notify(formatHelpText(commandLabel), 'info')
          return
        }

        case 'list': {
          notifyJobList(ctx, engine, parsed.includeInactive, now)
          return
        }

        case 'pause': {
          const res = engine.pauseJob(parsed.id)
          ctx.ui.notify(
            res.ok ? `Paused "${res.value.name}" (${res.value.id}).` : res.error,
            res.ok ? 'info' : 'error',
          )
          return
        }

        case 'resume': {
          const res = engine.resumeJob(parsed.id)
          ctx.ui.notify(
            res.ok ? formatJobReceipt('Resumed', res.value, now) : res.error,
            res.ok ? 'info' : 'error',
          )
          return
        }

        case 'run': {
          const res = engine.runNow(parsed.id)
          if (!res.ok) {
            ctx.ui.notify(res.error, 'error')
            return
          }
          ctx.ui.notify(
            res.value.queued
              ? `Queued "${res.value.job.name}" (${res.value.job.id}) to run once idle.`
              : `Triggered "${res.value.job.name}" (${res.value.job.id}).`,
            'info',
          )
          return
        }

        case 'delete': {
          const res = engine.deleteJob(parsed.id)
          ctx.ui.notify(
            res.ok ? `Deleted "${res.value.name}" (${res.value.id}).` : res.error,
            res.ok ? 'info' : 'error',
          )
          return
        }

        case 'clear': {
          const count = engine.clearJobs(parsed.includeActive)
          ctx.ui.notify(
            count > 0
              ? `Removed ${count} scheduled job${count === 1 ? '' : 's'}.`
              : 'No matching scheduled jobs to clear.',
            'info',
          )
          return
        }

        case 'widget': {
          const nextMode = deps.setWidgetMode(parsed.mode)
          ctx.ui.notify(`Schedule widget: ${nextMode}`, 'info')
          return
        }

        case 'create': {
          const res = engine.createJob({
            spec: parsed.spec,
            prompt: parsed.prompt,
            taskFile: parsed.taskFile,
          })
          ctx.ui.notify(
            res.ok ? formatJobReceipt('Created', res.value, now) : res.error,
            res.ok ? 'info' : 'error',
          )
          return
        }

        case 'error': {
          ctx.ui.notify(parsed.message, 'error')
          return
        }

        case 'fallback_nl': {
          if (deps.isAcpModel?.() || ctx.model?.provider === 'acp') {
            ctx.ui.notify(
              `ACP models cannot call the built-in schedule tool for natural-language parsing. Use a shorthand (e.g. /${commandLabel} +15s <task>) or run /${commandLabel} to open the wizard.`,
              'warning',
            )
            return
          }

          // 策略 A：本地未匹配到快捷语法的自然语言请求，交给当前 Agent 翻译并调用 schedule 工具
          if (config.nlFallback !== 'agent' || config.toolName === false) {
            ctx.ui.notify(
              `Could not parse "${parsed.rawInput}". Run /${commandLabel} help for syntax, or /${commandLabel} to open the wizard.`,
              'warning',
            )
            return
          }

          const localNow = formatDateTime(now, { timezone: config.timezone || undefined, compact: false })
          const tzName = config.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
          const prompt = [
            `The user ran /${commandLabel} with natural language:`,
            `"""${parsed.rawInput}"""`,
            `Current reference time: ${localNow} (${tzName}).`,
            `Translate this request into structured parameters and call the "${config.toolName}" tool (action: "create"), then confirm the human-readable schedule and next trigger time concisely. If the request is ambiguous, ask for clarification before creating it.`,
          ].join('\n')

          deps.sendNlFallback(prompt, parsed.rawInput, !ctx.isIdle())
          return
        }
      }
    },
  }
}

function notifyJobList(
  ctx: ExtensionCommandContext,
  engine: ScheduleEngine,
  includeInactive: boolean,
  now: number,
): void {
  const jobs = engine.listJobs({ includeInactive })
  if (jobs.length === 0) {
    ctx.ui.notify('No scheduled tasks.', 'info')
    return
  }
  const body = jobs
    .map((job) => formatJobLine(job, now))
    .join('\n')
  ctx.ui.notify(body, 'info')
}

function formatHelpText(cmd: string): string {
  return [
    `/${cmd}                              Open interactive manager & wizard`,
    `/${cmd} 5m Check CI status           Repeat every 5m`,
    `/${cmd} +20m Review deploy logs      One-shot in 20m`,
    `/${cmd} at 18:00 Summarize today     One-shot at clock time`,
    `/${cmd} daily 09:00 @file:.pi/tasks.md   Daily checklist patrol`,
    `/${cmd} weekdays 09:30 Check PRs     Mon-Fri at 09:30`,
    `/${cmd} "*/15 9-18 * * 1-5" Poll     Standard 5-field cron`,
    `/${cmd} <natural language>           Hands off to Agent to translate`,
    `/${cmd} list | pause | resume | run | del | clear | widget`,
  ].join('\n')
}

/** createScheduleCommand 依赖注入 */
export interface ScheduleCommandDeps {
  now(): number
  isAcpModel?(): boolean
  setWidgetMode(mode: ScheduleWidgetMode | 'toggle'): ScheduleWidgetMode
  sendNlFallback(content: string, rawInput: string, isBusy: boolean): void
}

export { NL_FALLBACK_MESSAGE_TYPE }
