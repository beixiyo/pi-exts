/**
 * schedule 配置：默认值与归一化（非法项静默回退默认，绝不抛错）
 *
 * ## 配置（~/.pi/agent/settings.json 或 <cwd>/.pi/settings.json 的 "@jl-org/pi-exts".schedule 键，整段可省略）
 *
 * ```jsonc
 * {
 *   "@jl-org/pi-exts": {
 *     "schedule": {
 *       "enabled": true,
 *       "commandName": "schedule",         // 注册的斜杠命令名；设为 false 禁用命令
 *       "toolName": "schedule",            // 注册给 Agent 的工具名；设为 false 禁用工具
 *       "maxJobs": 20,                     // 活跃任务上限（1..100）
 *       "minIntervalMs": 10000,            // 最小触发间隔（ms，1000..3600000）
 *       "defaultTtlMs": 604800000,         // 循环任务默认 7 天过期（0 表示不过期）
 *       "tickMs": 1000,                    // 调度轮询周期（ms，500..10000）
 *       "deferWhileTyping": true,          // 输入框有未发送草稿时顺延触发
 *       "pauseOnAbort": false,             // 用户按 Esc 中断定时唤醒后是否自动暂停该任务（默认仅中止本次）
 *       "maxConsecutiveErrors": 3,         // 连续报错 N 次自动暂停熔断（0 表示不熔断）
 *       "allowRecurringFromTrigger": false,// 是否允许定时回调里再新建循环任务
 *       "expandCommands": true,            // prompt 以 / 开头时展开扩展命令与 skill
 *       "nlFallback": "agent",             // "agent" | "error"
 *       "widget": "off",                   // "off" | "compact"
 *       "showStatus": true,                // 向 footer/statusline 上报倒计时摘要
 *       "timezone": ""                     // 可选默认 IANA 时区，空串走本地时区
 *     }
 *   }
 * }
 * ```
 */
import { readExtensionConfig, type SettingsReadOptions } from '../../lib/settings'
import type { NaturalLanguageFallback, ScheduleConfig, ScheduleWidgetMode } from './types'
import { isNum, isStr } from '../../lib/is'

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_TTL_MS = 365 * DAY_MS

export const DEFAULTS: ScheduleConfig = {
  enabled: true,
  commandName: 'schedule',
  toolName: 'schedule',
  maxJobs: 20,
  minIntervalMs: 10_000,
  defaultTtlMs: 7 * DAY_MS,
  tickMs: 1000,
  deferWhileTyping: true,
  pauseOnAbort: false,
  maxConsecutiveErrors: 3,
  allowRecurringFromTrigger: false,
  expandCommands: true,
  nlFallback: 'agent',
  widget: 'off',
  showStatus: true,
  timezone: '',
}

/** 读取并归一化 schedule 配置；可传入 raw 覆盖以便单测 */
export function loadConfig(raw?: Record<string, unknown>, options?: SettingsReadOptions): ScheduleConfig {
  const cfg = raw ?? readExtensionConfig('schedule', options)
  if (!cfg) return { ...DEFAULTS }

  return {
    enabled: cfg.enabled !== false,
    commandName: parseIdentifier(cfg.commandName, DEFAULTS.commandName, true),
    toolName: parseIdentifier(cfg.toolName, DEFAULTS.toolName, false),
    maxJobs: parseIntRange(cfg.maxJobs, 1, 100, DEFAULTS.maxJobs),
    minIntervalMs: parseIntRange(cfg.minIntervalMs, 1000, 3_600_000, DEFAULTS.minIntervalMs),
    defaultTtlMs: parseIntRange(cfg.defaultTtlMs, 0, MAX_TTL_MS, DEFAULTS.defaultTtlMs),
    tickMs: parseIntRange(cfg.tickMs, 500, 10_000, DEFAULTS.tickMs),
    deferWhileTyping: cfg.deferWhileTyping !== false,
    pauseOnAbort: cfg.pauseOnAbort === true,
    maxConsecutiveErrors: parseIntRange(cfg.maxConsecutiveErrors, 0, 50, DEFAULTS.maxConsecutiveErrors),
    allowRecurringFromTrigger: cfg.allowRecurringFromTrigger === true,
    expandCommands: cfg.expandCommands !== false,
    nlFallback: parseNlFallback(cfg.nlFallback) ?? DEFAULTS.nlFallback,
    widget: parseWidgetMode(cfg.widget) ?? DEFAULTS.widget,
    showStatus: cfg.showStatus !== false,
    timezone: parseTimezone(cfg.timezone),
  }
}

function parseNlFallback(value: unknown): NaturalLanguageFallback | undefined {
  return value === 'agent' || value === 'error' ? value : undefined
}

function parseWidgetMode(value: unknown): ScheduleWidgetMode | undefined {
  return value === 'off' || value === 'compact' ? value : undefined
}

function parseIntRange(value: unknown, min: number, max: number, fallback: number): number {
  return isNum(value) && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
}

function parseIdentifier(value: unknown, fallback: string | false, stripLeadingSlash: boolean): string | false {
  if (value === false) return false
  if (!isStr(value)) return fallback
  const trimmed = stripLeadingSlash ? value.trim().replace(/^\/+/, '') : value.trim()
  return trimmed && !/\s/.test(trimmed) ? trimmed : fallback
}

function parseTimezone(value: unknown): string {
  if (!isStr(value)) return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed })
    return trimmed
  }
  catch {
    return ''
  }
}
