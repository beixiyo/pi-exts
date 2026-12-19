/**
 * Agent 可调用的 schedule 工具：创建、查看、更新、暂停、恢复、立即触发与删除定时任务
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { type Static, Type } from 'typebox'
import { describeSchedule } from './parser'
import { formatJobLine, formatJobReceipt } from './renderer'
import type { ScheduleEngine } from './scheduler'
import type { ScheduledJob } from './types'

const scheduleParameters = Type.Object({
  action: Type.Union([
    Type.Literal('create'),
    Type.Literal('list'),
    Type.Literal('update'),
    Type.Literal('pause'),
    Type.Literal('resume'),
    Type.Literal('delete'),
    Type.Literal('run'),
  ], {
    description: 'Operation to perform on scheduled tasks.',
  }),
  id: Type.Optional(Type.String({
    minLength: 1,
    description: 'Job ID (full or unique prefix) or exact job name. Required for update, pause, resume, delete, and run.',
  })),
  name: Type.Optional(Type.String({
    minLength: 1,
    description: 'Short human-readable label for the job. Auto-derived from prompt or taskFile if omitted.',
  })),
  kind: Type.Optional(Type.Union([
    Type.Literal('interval'),
    Type.Literal('once'),
    Type.Literal('cron'),
  ], {
    description: 'Optional schedule kind constraint. Auto-detected from schedule text when omitted.',
  })),
  schedule: Type.Optional(Type.String({
    minLength: 1,
    description:
      'When to run. Accepts human shorthands ("5m", "every 15m", "+20m", "in 1h", "at 18:00", "tomorrow 09:00", "hourly", "daily 09:00", "weekdays 09:30", "weekly mon,wed 10:00", "monthly 1 09:00"), ISO timestamps ("2026-12-18T09:00"), or standard 5/6-field cron expressions ("30 9 * * 1-5").',
  })),
  timezone: Type.Optional(Type.String({
    minLength: 1,
    description: 'Optional IANA timezone for cron schedules (e.g. "Asia/Shanghai", "America/New_York"). Defaults to local timezone.',
  })),
  prompt: Type.Optional(Type.String({
    description: 'Instruction executed when the schedule wakes the agent. Required unless taskFile is provided.',
  })),
  taskFile: Type.Optional(Type.String({
    minLength: 1,
    description: 'Optional path to a user task checklist file (e.g. ".pi/tasks.md"). On wakeup the agent reads it, executes pending tasks, and updates status.',
  })),
  maxRuns: Type.Optional(Type.Integer({
    minimum: 1,
    description: 'Maximum executions before auto-completing. Pass omit/undefined for unlimited (bounded by expiresIn).',
  })),
  expiresIn: Type.Optional(Type.String({
    description: 'Auto-expiry lifetime for recurring jobs (e.g. "2h", "7d", or "never"). Defaults to extension defaultTtlMs.',
  })),
  expandCommands: Type.Optional(Type.Boolean({
    description: 'When prompt starts with "/", dispatch as a Pi slash command or skill template (default true).',
  })),
  includeInactive: Type.Optional(Type.Boolean({
    description: 'For action="list", include paused/completed/expired jobs (default true).',
  })),
  includeHistory: Type.Optional(Type.Boolean({
    description: 'For action="list", include compact recent run history per job (default false).',
  })),
})

/** 构造 schedule 工具定义 */
export function createScheduleTool(
  toolName: string,
  engine: ScheduleEngine,
): ToolDefinition<typeof scheduleParameters, ScheduleToolDetails> {
  return {
    name: toolName,
    label: 'Schedule',
    description:
      'Create and manage non-blocking scheduled tasks in the current Pi session that wake the agent at intervals, specific times, or cron schedules to run a prompt or inspect a user task file. Prefer this over blocking bash sleep waits.',
    promptSnippet: 'Schedule recurring or one-shot wakeups (intervals, timestamps, cron, or task checklists).',
    promptGuidelines: [
      'When the user asks for reminders, periodic checks, delayed follow-ups, or recurring task execution, use the schedule tool instead of blocking with bash sleep.',
      'Prefer concise human shorthands ("5m", "+20m", "daily 09:00", "weekdays 09:30") or standard 5/6-field cron expressions ("30 9 * * 1-5"). Always check the returned upcoming run times to confirm your schedule matches the user\'s intent.',
      'For self-paced polling where the user did not specify a fixed interval, schedule a one-shot ("once") follow-up after each check rather than an unbounded recurring loop.',
    ],
    executionMode: 'sequential',
    parameters: scheduleParameters,

    async execute(_toolCallId, params) {
      return executeScheduleTool(engine, params)
    },

    renderCall(args, theme) {
      const pieces = [theme.fg('accent', args.action)]
      if (args.schedule) pieces.push(theme.fg('dim', args.schedule))
      if (args.id) pieces.push(theme.fg('dim', args.id))
      if (args.name) pieces.push(args.name)
      else if (args.taskFile) pieces.push(theme.fg('dim', `@file:${args.taskFile}`))
      else if (args.prompt) {
        const first = args.prompt.split(/\r?\n/, 1)[0]!.trim()
        pieces.push(first.length > 48 ? `${first.slice(0, 47)}…` : first)
      }
      return new Text(`⏱ ${pieces.join(' · ')}`, 0, 0)
    },

    renderResult(result, options, theme) {
      const details = result.details
      const text = result.content.find((c) => c.type === 'text')?.text ?? ''
      if (!details) return new Text(text, 0, 0)

      if (options.expanded) {
        return new Text(text, 0, 0)
      }

      if (details.job) {
        const sched = describeSchedule(details.job.spec)
        return new Text(
          `${theme.fg('accent', `${details.action}`)} ${details.job.name} ${theme.fg('dim', `(${details.job.id} · ${sched})`)}`,
          0,
          0,
        )
      }

      if (details.count !== undefined) {
        return new Text(theme.fg('dim', `${details.count} scheduled job${details.count === 1 ? '' : 's'}`), 0, 0)
      }

      return new Text(text.split(/\r?\n/, 1)[0] ?? '', 0, 0)
    },
  }
}

/** 独立执行函数，方便单测直接调用 */
export function executeScheduleTool(
  engine: ScheduleEngine,
  params: ScheduleToolParams,
): {
  content: Array<{ type: 'text'; text: string }>
  details: ScheduleToolDetails
  isError?: boolean
} {
  if (engine.disabledReason) return errorResult(params.action, engine.disabledReason)
  const now = engine.now()

  switch (params.action) {
    case 'create': {
      if (!params.schedule) {
        return errorResult('create', 'Parameter "schedule" is required for action "create".')
      }
      const res = engine.createJob({
        name: params.name,
        kind: params.kind,
        schedule: params.schedule,
        timezone: params.timezone,
        prompt: params.prompt,
        taskFile: params.taskFile,
        maxRuns: params.maxRuns,
        expiresIn: params.expiresIn,
        expandCommands: params.expandCommands,
      })
      if (!res.ok) return errorResult('create', res.error)
      return {
        content: [{ type: 'text', text: formatJobReceipt('Created', res.value, now) }],
        details: { action: 'create', job: res.value },
      }
    }

    case 'list': {
      const jobs = engine.listJobs({ includeInactive: params.includeInactive ?? true })
      if (jobs.length === 0) {
        return {
          content: [{ type: 'text', text: 'No scheduled jobs.' }],
          details: { action: 'list', count: 0 },
        }
      }
      const body = jobs
        .map((job) => formatJobLine(job, now, { includeHistory: params.includeHistory }))
        .join('\n\n')
      return {
        content: [{ type: 'text', text: `Scheduled jobs (${jobs.length}):\n\n${body}` }],
        details: { action: 'list', count: jobs.length },
      }
    }

    case 'update': {
      if (!params.id) return errorResult('update', 'Parameter "id" is required for action "update".')
      const res = engine.updateJob(params.id, {
        name: params.name,
        kind: params.kind,
        schedule: params.schedule,
        timezone: params.timezone,
        prompt: params.prompt,
        taskFile: params.taskFile,
        maxRuns: params.maxRuns,
        expiresIn: params.expiresIn,
        expandCommands: params.expandCommands,
      })
      if (!res.ok) return errorResult('update', res.error)
      return {
        content: [{ type: 'text', text: formatJobReceipt('Updated', res.value, now) }],
        details: { action: 'update', job: res.value },
      }
    }

    case 'pause': {
      if (!params.id) return errorResult('pause', 'Parameter "id" is required for action "pause".')
      const res = engine.pauseJob(params.id)
      if (!res.ok) return errorResult('pause', res.error)
      return {
        content: [{ type: 'text', text: `Paused schedule "${res.value.name}" (${res.value.id}).` }],
        details: { action: 'pause', job: res.value },
      }
    }

    case 'resume': {
      if (!params.id) return errorResult('resume', 'Parameter "id" is required for action "resume".')
      const res = engine.resumeJob(params.id)
      if (!res.ok) return errorResult('resume', res.error)
      return {
        content: [{ type: 'text', text: formatJobReceipt('Resumed', res.value, now) }],
        details: { action: 'resume', job: res.value },
      }
    }

    case 'delete': {
      if (!params.id) return errorResult('delete', 'Parameter "id" is required for action "delete".')
      const res = engine.deleteJob(params.id)
      if (!res.ok) return errorResult('delete', res.error)
      return {
        content: [{ type: 'text', text: `Deleted schedule "${res.value.name}" (${res.value.id}).` }],
        details: { action: 'delete', job: res.value },
      }
    }

    case 'run': {
      if (!params.id) return errorResult('run', 'Parameter "id" is required for action "run".')
      const res = engine.runNow(params.id)
      if (!res.ok) return errorResult('run', res.error)
      const status = res.value.queued ? 'Queued immediate run (will start once current turn settles)' : 'Triggered immediate run'
      return {
        content: [{ type: 'text', text: `${status} for "${res.value.job.name}" (${res.value.job.id}).` }],
        details: { action: 'run', job: res.value.job },
      }
    }
  }
}

function errorResult(action: ScheduleToolParams['action'], error: string) {
  return {
    content: [{ type: 'text' as const, text: error }],
    details: { action },
    isError: true,
  }
}

/** schedule 工具参数类型 */
export type ScheduleToolParams = Static<typeof scheduleParameters>

/** schedule 工具结果详情 */
export interface ScheduleToolDetails {
  action: ScheduleToolParams['action']
  job?: ScheduledJob
  count?: number
}
