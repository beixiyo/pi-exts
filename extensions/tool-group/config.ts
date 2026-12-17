/**
 * tool-group 配置：类型、默认值与归一化（非法项静默回退默认，绝不抛错）
 *
 * ## 配置（~/.pi/agent/settings.json 或 <cwd>/.pi/settings.json 的 "@jl-org/pi-exts".toolGroup 键，整段可省略）
 * 注意：lib/settings.ts 按二级扩展键合并，项目级 .pi/settings.json 若声明 toolGroup 只覆盖同名对象，不影响其他扩展
 *
 * ```jsonc
 * {
 *   "@jl-org/pi-exts": {
 *     "toolGroup": {
 *       "enabled": true,
 *       "defaultCollapsed": true,          // 运行完成后默认折叠为 1 行汇总
 *       "runningBehavior": "show-running", // "show-running" | "expand-group" | "collapse"
 *       "minGroupSize": 1,                 // 连续 >= N 条合并成组（1..50；默认 1 让单条工具也保持紧凑一致）
 *       "soloFoldTools": ["codemode"],     // 当 minGroupSize > 1 时，仍单独折叠的工具名列表
 *       "alwaysVisibleTools": ["ask_user"],// 永不进组、保持原样并作为分组边界的工具名列表
 *       "keepErrorsVisible": true,         // 折叠态下是否露出失败条目的错误摘要行
 *       "foldThinking": true,              // 是否折叠思考过程（纯工具步骤合进组，独立思考原地折成 1 行）
 *       "thinkingRunningBehavior": "show", // "show"（思考流式输出时实时显示，结束即折）| "collapse"（思考中也折为 1 行）
 *       "absorbThinking": true,            // 纯工具步骤里的思考是否合并进所属工具组（避免切碎工具组）
 *       "showThinkingCount": true,         // 工具组汇总行是否显示思考次数（如 3 thoughts）
 *       "showThinkingPreview": true,       // 思考折叠行是否显示摘要预览文本
 *       "expandNativeOnMemberOpen": false, // 点开第 3 层原生卡片时是否自动展开 Pi 全量输出
 *       "showIcons": true,                 // 是否显示 vv-icons Nerd Font 图标（未显式配置时继承 toolIcons.enabled）
 *       "showDuration": true,              // 汇总行与清单行是否显示耗时
 *       "showCodemodeChildren": true,      // 是否穿透显示 codemode 内部子调用计数
 *       "maxSummaryItems": 5,              // 汇总行最多展示几种工具计数（1..20）
 *       "maxCodemodeSummaryItems": 4,      // codemode 括号内最多展示几种子工具计数（1..20）
 *       "paddingY": 1,                     // 折叠条上下内边距行数（0..3；默认 1 与 Pi 原生消息卡片一致）
 *       "colors": {                        // 均支持主题背景 token | 颜色值(#RRGGBB/oklch/okhsl) | "transparent"
 *         "headerBg": "selectedBg",        // 正常/运行态折叠条背景
 *         "errorHeaderBg": "toolErrorBg",  // 有失败时的折叠条与错误摘要背景
 *         "listBg": "customMessageBg",     // 展开第 2 层清单抽屉背景
 *         "thinkingBg": "customMessageBg"  // 独立思考折叠条背景
 *       },
 *       "commandName": "tool-group"        // 注册的斜杠命令名；设为 false 不注册命令
 *     }
 *   }
 * }
 * ```
 */
import { type BgSpec, parseBgSpec } from '../../lib/fold-bar'
import { readExtensionConfig, type SettingsReadOptions } from '../../lib/settings'

const VALID_RUNNING_BEHAVIORS = new Set<RunningBehavior>(['show-running', 'expand-group', 'collapse'])
const VALID_THINKING_RUNNING = new Set<ThinkingRunningBehavior>(['show', 'collapse'])

export const DEFAULTS: ToolGroupConfig = {
  enabled: true,
  defaultCollapsed: true,
  runningBehavior: 'show-running',
  minGroupSize: 1,
  soloFoldTools: ['codemode'],
  alwaysVisibleTools: ['ask_user'],
  keepErrorsVisible: true,
  foldThinking: true,
  thinkingRunningBehavior: 'show',
  absorbThinking: true,
  showThinkingCount: true,
  showThinkingPreview: true,
  expandNativeOnMemberOpen: false,
  showIcons: true,
  showDuration: true,
  showCodemodeChildren: true,
  maxSummaryItems: 5,
  maxCodemodeSummaryItems: 4,
  paddingY: 1,
  colors: {
    headerBg: { kind: 'token', token: 'selectedBg' },
    errorHeaderBg: { kind: 'token', token: 'toolErrorBg' },
    listBg: { kind: 'token', token: 'customMessageBg' },
    thinkingBg: { kind: 'token', token: 'customMessageBg' },
  },
  commandName: 'tool-group',
}

/** 读取并归一化 toolGroup 配置；可传入 raw 覆盖以便单测 */
export function loadConfig(raw?: Record<string, unknown>, options?: SettingsReadOptions): ToolGroupConfig {
  const cfg = raw ?? readExtensionConfig('toolGroup', options)
  const defaultShowIcons = raw ? DEFAULTS.showIcons : readExtensionConfig('toolIcons', options)?.enabled !== false
  if (!cfg) {
    return {
      ...DEFAULTS,
      showIcons: defaultShowIcons,
    }
  }

  const colorsObj = asRecord(cfg.colors)

  return {
    enabled: cfg.enabled !== false,
    defaultCollapsed: cfg.defaultCollapsed !== false,
    runningBehavior: parseRunningBehavior(cfg.runningBehavior) ?? DEFAULTS.runningBehavior,
    minGroupSize: parseIntRange(cfg.minGroupSize, 1, 50, DEFAULTS.minGroupSize),
    soloFoldTools: parseToolNameList(cfg.soloFoldTools, DEFAULTS.soloFoldTools),
    alwaysVisibleTools: parseToolNameList(cfg.alwaysVisibleTools, DEFAULTS.alwaysVisibleTools),
    keepErrorsVisible: cfg.keepErrorsVisible !== false,
    foldThinking: cfg.foldThinking !== false,
    thinkingRunningBehavior: parseThinkingRunningBehavior(cfg.thinkingRunningBehavior) ?? DEFAULTS.thinkingRunningBehavior,
    absorbThinking: cfg.absorbThinking !== false,
    showThinkingCount: cfg.showThinkingCount !== false,
    showThinkingPreview: cfg.showThinkingPreview !== false,
    expandNativeOnMemberOpen: cfg.expandNativeOnMemberOpen === true,
    showIcons: typeof cfg.showIcons === 'boolean' ? cfg.showIcons : defaultShowIcons,
    showDuration: cfg.showDuration !== false,
    showCodemodeChildren: cfg.showCodemodeChildren !== false,
    maxSummaryItems: parseIntRange(cfg.maxSummaryItems, 1, 20, DEFAULTS.maxSummaryItems),
    maxCodemodeSummaryItems: parseIntRange(cfg.maxCodemodeSummaryItems, 1, 20, DEFAULTS.maxCodemodeSummaryItems),
    paddingY: parseIntRange(cfg.paddingY, 0, 3, DEFAULTS.paddingY),
    colors: {
      headerBg: parseBgSpec(colorsObj?.headerBg) ?? DEFAULTS.colors.headerBg,
      errorHeaderBg: parseBgSpec(colorsObj?.errorHeaderBg) ?? DEFAULTS.colors.errorHeaderBg,
      listBg: parseBgSpec(colorsObj?.listBg) ?? DEFAULTS.colors.listBg,
      thinkingBg: parseBgSpec(colorsObj?.thinkingBg) ?? DEFAULTS.colors.thinkingBg,
    },
    commandName: parseCommandName(cfg.commandName, DEFAULTS.commandName),
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseRunningBehavior(value: unknown): RunningBehavior | undefined {
  return typeof value === 'string' && VALID_RUNNING_BEHAVIORS.has(value as RunningBehavior)
    ? value as RunningBehavior
    : undefined
}

function parseThinkingRunningBehavior(value: unknown): ThinkingRunningBehavior | undefined {
  return typeof value === 'string' && VALID_THINKING_RUNNING.has(value as ThinkingRunningBehavior)
    ? value as ThinkingRunningBehavior
    : undefined
}

function parseIntRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
}

function parseToolNameList(value: unknown, fallback: readonly string[]): readonly string[] {
  if (!Array.isArray(value)) return fallback
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function parseCommandName(value: unknown, fallback: string | false): string | false {
  if (value === false) return false
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().replace(/^\/+/, '')
  return trimmed && !/\s/.test(trimmed) ? trimmed : fallback
}

/** 组内存在运行中工具或处于活跃工具回合时的展示策略 */
export type RunningBehavior =
  /** 折叠态汇总行下方只自动展开最后一个运行/刚结束的工具（遵循原生最大高度），出现正文或回合结束自动收起 */
  | 'show-running'
  /** 只要组内处于活跃工具回合就展开第 2 层清单，出现正文或回合结束自动折叠 */
  | 'expand-group'
  /** 运行中也保持折叠态（只展示 1 行汇总） */
  | 'collapse'

/** 思考过程正在流式输出时的展示策略 */
export type ThinkingRunningBehavior =
  /** 思考流式输出期间实时显示完整内容，结束或正文/工具出现后自动折叠 */
  | 'show'
  /** 思考流式输出期间也保持 1 行摘要预览 */
  | 'collapse'

/** 折叠条与清单面板背景配色 */
export interface ToolGroupColorsConfig {
  /**
   * 正常/运行态折叠汇总条背景色
   * @default 'selectedBg'
   */
  headerBg: BgSpec
  /**
   * 有失败调用时的折叠汇总条与错误摘要背景色
   * @default 'toolErrorBg'
   */
  errorHeaderBg: BgSpec
  /**
   * 第 2 层展开清单抽屉背景色
   * @default 'customMessageBg'
   */
  listBg: BgSpec
  /**
   * 独立思考折叠条背景色
   * @default 'customMessageBg'
   */
  thinkingBg: BgSpec
}

/** tool-group 完整配置 */
export interface ToolGroupConfig {
  /**
   * 是否启用工具分组折叠
   * @default true
   */
  enabled: boolean
  /**
   * 组内所有调用完成后，是否默认折叠为 1 行汇总
   * @default true
   */
  defaultCollapsed: boolean
  /**
   * 组内存在运行中工具时的展示策略
   * @default 'show-running'
   */
  runningBehavior: RunningBehavior
  /**
   * 连续工具达到该数量即折叠为组（默认 1，确保单条工具与多条组视觉体量一致）
   * @default 1
   */
  minGroupSize: number
  /**
   * 当 minGroupSize > 1 时，仍单独折叠的工具名列表
   * @default ['codemode']
   */
  soloFoldTools: readonly string[]
  /**
   * 永不进组、始终保持原生显示并切开前后分组的工具名列表
   * @default ['ask_user']
   */
  alwaysVisibleTools: readonly string[]
  /**
   * 折叠态下是否在汇总行下方保留失败条目的单行错误摘要
   * @default true
   */
  keepErrorsVisible: boolean
  /**
   * 是否折叠思考过程（纯工具步骤的思考合进工具组，独立思考原地折为 1 行）
   * @default true
   */
  foldThinking: boolean
  /**
   * 思考过程正在流式输出时的展示策略
   * @default 'show'
   */
  thinkingRunningBehavior: ThinkingRunningBehavior
  /**
   * 纯工具步骤中的思考是否合并吸收进所属工具组（避免把连续工具切碎）
   * @default true
   */
  absorbThinking: boolean
  /**
   * 工具组汇总行是否展示思考次数（如 3 thoughts）
   * @default true
   */
  showThinkingCount: boolean
  /**
   * 思考折叠行是否显示首行摘要预览
   * @default true
   */
  showThinkingPreview: boolean
  /**
   * 在第 2 层清单点击某条展开第 3 层原生卡片时，是否同时把 Pi 原生输出切为展开态
   * @default false
   */
  expandNativeOnMemberOpen: boolean
  /**
   * 是否显示 vv-icons Nerd Font 图标（未显式配置时继承 toolIcons.enabled）
   * @default true
   */
  showIcons: boolean
  /**
   * 汇总行与清单行是否显示耗时
   * @default true
   */
  showDuration: boolean
  /**
   * 是否透出 codemode 内部嵌套子调用计数
   * @default true
   */
  showCodemodeChildren: boolean
  /**
   * 汇总行最多展示几种工具计数
   * @default 5
   */
  maxSummaryItems: number
  /**
   * codemode 汇总括号内最多展示几种子工具计数
   * @default 4
   */
  maxCodemodeSummaryItems: number
  /**
   * 折叠汇总条与独立思考条的上下内边距行数（0 为紧凑单行，1 与 Pi 原生消息卡片一致）
   * @default 1
   */
  paddingY: number
  /**
   * 折叠条与清单面板背景配色
   */
  colors: ToolGroupColorsConfig
  /**
   * 注册的斜杠命令名；设为 false 禁用命令注册
   * @default 'tool-group'
   */
  commandName: string | false
}
