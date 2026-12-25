/**
 * changes 配置：类型、默认值与归一化（非法项静默回退默认，绝不抛错）
 *
 * ## 配置（~/.pi/agent/settings.json 或 <cwd>/.pi/settings.json 的 "@jl-org/pi-exts".changes 键，整段可省略）
 *
 * ```jsonc
 * {
 *   "@jl-org/pi-exts": {
 *     "changes": {
 *       "enabled": true,
 *       "showTurnBar": true,          // 每轮结束后在底部自动显示本轮改动折叠条
 *       "diffLayout": "auto",         // "auto"（按宽度自适应双栏/单栏）| "split" | "unified"（缺省继承 diffHighlight.layout）
 *       "splitMinWidth": 110,         // auto 模式启用双栏 diff 的最小宽度（60..300；缺省继承 diffHighlight.splitMinWidth）
 *       "maxInlineDiffRows": 20,      // 底部折叠条展开单文件 diff 的视口最大行数（4..80）
 *       "paddingY": 1,                // 折叠条上下内边距行数（0..3；默认 1 与 tool-group 一致）
 *       "commandName": "changes",     // 注册的斜杠命令名；设为 false 禁用命令
 *       "maxSessions": 30,            // LRU 缓存保留的最多会话目录数（1..500）
 *       "maxTotalBytes": 52428800,    // 磁盘基线缓存总占用上限（默认 50MB；1MB..2GB）
 *       "ttlDays": 7,                 // 闲置会话缓存自动过期天数（1..365）
 *       "maxFileBytes": 524288,       // 单文件快照上限（默认 512KB；4KB..10MB）
 *       "contextLines": 3,            // 净 diff 上下文行数（0..20）
 *       "showIcons": true,            // 是否显示 vv-icons 文件图标（缺省继承 toolIcons.enabled）
 *       "gitView": true,              // /changes 面板是否允许 Tab 切换到纯只读 git 工作区视图
 *       "defaultMode": "turn"         // /changes 默认视角："turn"（最近一轮）| "session" | "git"
 *     }
 *   }
 * }
 * ```
 */
import { readExtensionConfig, type SettingsReadOptions } from '../../lib/settings'
import { type DiffLayoutMode, loadConfig as loadDiffHighlightConfig } from '../diff-highlight/config'
import { isBool, isNum, isStr } from '../../lib/is'

const MIN_TOTAL_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
const MIN_FILE_BYTES = 4 * 1024
const MAX_FILE_BYTES = 10 * 1024 * 1024

export const DEFAULTS: ChangesConfig = {
  enabled: true,
  showTurnBar: true,
  diffLayout: 'auto',
  splitMinWidth: 110,
  maxInlineDiffRows: 20,
  paddingY: 1,
  commandName: 'changes',
  maxSessions: 30,
  maxTotalBytes: 50 * 1024 * 1024,
  ttlDays: 7,
  maxFileBytes: 512 * 1024,
  contextLines: 3,
  showIcons: true,
  gitView: true,
  defaultMode: 'turn',
}

/** 读取并归一化 changes 配置；可传入 raw 覆盖以便单测 */
export function loadConfig(raw?: Record<string, unknown>, options?: SettingsReadOptions): ChangesConfig {
  const cfg = raw ?? readExtensionConfig('changes', options)
  const diffDefaults = raw ? undefined : loadDiffHighlightConfig(undefined, options)
  const defaultDiffLayout = diffDefaults?.layout ?? DEFAULTS.diffLayout
  const defaultSplitMinWidth = diffDefaults?.splitMinWidth ?? DEFAULTS.splitMinWidth
  const defaultShowIcons = raw ? DEFAULTS.showIcons : readExtensionConfig('toolIcons', options)?.enabled !== false
  if (!cfg) {
    return {
      ...DEFAULTS,
      diffLayout: defaultDiffLayout,
      splitMinWidth: defaultSplitMinWidth,
      showIcons: defaultShowIcons,
    }
  }

  const gitView = cfg.gitView !== false
  const parsedMode = parseViewMode(cfg.defaultMode) ?? DEFAULTS.defaultMode

  return {
    enabled: cfg.enabled !== false,
    showTurnBar: cfg.showTurnBar !== false,
    diffLayout: parseDiffLayout(cfg.diffLayout) ?? defaultDiffLayout,
    splitMinWidth: parseIntRange(cfg.splitMinWidth, 60, 300, defaultSplitMinWidth),
    maxInlineDiffRows: parseIntRange(cfg.maxInlineDiffRows, 4, 80, DEFAULTS.maxInlineDiffRows),
    paddingY: parseIntRange(cfg.paddingY, 0, 3, DEFAULTS.paddingY),
    commandName: parseCommandName(cfg.commandName, DEFAULTS.commandName),
    maxSessions: parseIntRange(cfg.maxSessions, 1, 500, DEFAULTS.maxSessions),
    maxTotalBytes: parseIntRange(cfg.maxTotalBytes, MIN_TOTAL_BYTES, MAX_TOTAL_BYTES, DEFAULTS.maxTotalBytes),
    ttlDays: parseIntRange(cfg.ttlDays, 1, 365, DEFAULTS.ttlDays),
    maxFileBytes: parseIntRange(cfg.maxFileBytes, MIN_FILE_BYTES, MAX_FILE_BYTES, DEFAULTS.maxFileBytes),
    contextLines: parseIntRange(cfg.contextLines, 0, 20, DEFAULTS.contextLines),
    showIcons: isBool(cfg.showIcons) ? cfg.showIcons : defaultShowIcons,
    gitView,
    defaultMode: !gitView && parsedMode === 'git' ? 'turn' : parsedMode,
  }
}

function parseViewMode(value: unknown): ChangesViewMode | undefined {
  return value === 'turn' || value === 'session' || value === 'git' ? value : undefined
}

function parseDiffLayout(value: unknown): DiffLayoutMode | undefined {
  return value === 'auto' || value === 'split' || value === 'unified' ? value : undefined
}

function parseIntRange(value: unknown, min: number, max: number, fallback: number): number {
  return isNum(value) && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
}

function parseCommandName(value: unknown, fallback: string | false): string | false {
  if (value === false) return false
  if (!isStr(value)) return fallback
  const trimmed = value.trim().replace(/^\/+/, '')
  return trimmed && !/\s/.test(trimmed) ? trimmed : fallback
}

/** /changes 审阅面板视角：turn 为最近一轮净改动，session 为本会话累计，git 为纯只读工作区 */
export type ChangesViewMode = 'turn' | 'session' | 'git'

/** changes 完整配置 */
export interface ChangesConfig {
  /**
   * 是否启用改动追踪与审阅
   * @default true
   */
  enabled: boolean
  /**
   * 每轮结束后是否在底部自动显示可点击的本轮改动折叠条
   * @default true
   */
  showTurnBar: boolean
  /**
   * Diff 展示布局策略（auto 根据终端宽度自动切换双栏/单栏）
   * @default 'auto'
   */
  diffLayout: DiffLayoutMode
  /**
   * auto 模式下启用双栏 diff 的最小宽度（列）
   * @default 110
   */
  splitMinWidth: number
  /**
   * 底部折叠条内展开单文件 diff 的最大视口行数（超出可鼠标滚轮滚动）
   * @default 20
   */
  maxInlineDiffRows: number
  /**
   * 底部折叠条上下内边距行数（0 为紧凑单行，1 与 tool-group / Pi 卡片一致）
   * @default 1
   */
  paddingY: number
  /**
   * 注册的斜杠命令名；设为 false 禁用命令注册
   * @default 'changes'
   */
  commandName: string | false
  /**
   * LRU 缓存保留的最多会话目录数
   * @default 30
   */
  maxSessions: number
  /**
   * 磁盘基线缓存总占用上限（字节）
   * @default 52428800
   */
  maxTotalBytes: number
  /**
   * 闲置会话缓存自动过期天数
   * @default 7
   */
  ttlDays: number
  /**
   * 单文件基线快照大小上限（字节）；超出时只记路径不存原文
   * @default 524288
   */
  maxFileBytes: number
  /**
   * 净 diff 展示的上下文行数
   * @default 3
   */
  contextLines: number
  /**
   * 是否显示 vv-icons 文件图标（未配置时继承 toolIcons.enabled）
   * @default true
   */
  showIcons: boolean
  /**
   * /changes 面板是否允许 Tab 切换到纯只读 git 工作区视图
   * @default true
   */
  gitView: boolean
  /**
   * 打开 /changes 时的默认视角
   * @default 'turn'
   */
  defaultMode: ChangesViewMode
}
