/**
 * diff-highlight 配置：类型、默认值与归一化（非法项静默回退默认，绝不抛错）
 *
 * ## 配置（~/.pi/agent/settings.json 或 <cwd>/.pi/settings.json 的 "@jl-org/pi-exts".diffHighlight 键，整段可省略）
 * 注意：lib/settings.ts 按二级扩展键合并，项目级 .pi/settings.json 若声明 diffHighlight 只覆盖同名对象，不影响其他扩展
 *
 * ```jsonc
 * {
 *   "@jl-org/pi-exts": {
 *     "diffHighlight": {
 *       "enabled": true,
 *       "layout": "auto",              // "auto"（按宽度自动切换双栏/单栏）| "split" | "unified"
 *       "splitMinWidth": 110,          // auto 模式下启用双栏 diff 的最小可用宽度（60..300）
 *       "appearance": "auto",          // "auto" | "dark" | "light"
 *       "cardBg": "toolPendingBg",     // 主题背景 token | 颜色值(#RRGGBB/oklch/okhsl) | "native" | "transparent"
 *       "fallbackBg": "transparent",   // "transparent" | "card" | 主题背景 token | 颜色值
 *       "fullBleed": true,             // 增删行背景是否铺满卡片全宽（含左右 padding）
 *       "dark": {                      // 深色配色（默认参照 vv-git.nvim）
 *         "addLine": "#323C33",
 *         "delLine": "#2D1615",
 *         "addWord": "#3E5633",
 *         "delWord": "#621D21"
 *       },
 *       "light": {                     // 浅色配色（显式色值优先，未指定时按比例混入主题底色）
 *         "lineMix": 0.12,
 *         "wordMix": 0.28
 *       },
 *       "wordDiff": {
 *         "enabled": true,
 *         "minSimilarity": 0.25,       // 低于该相似度时不涂词级背景，避免噪声
 *         "maxTokens": 240,            // 单侧/矩阵词级对比预算上限（内部硬上限 1000）
 *         "pairing": "equal"           // "equal" | "none"
 *       },
 *       "tabWidth": 3,                 // Tab 展开空格数（1..16）
 *       "indentWrappedLines": true,    // 折行续行是否与代码列对齐缩进
 *       "syntax": {
 *         "enabled": true,
 *         "plainFg": "text",           // 无语法高亮时增删行前景色（主题 token）
 *         "contextFg": "toolDiffContext", // 无语法高亮时上下文行前景色（主题 token）
 *         "filenames": {},             // 文件名 → 语言名或 false（禁用），优先于内置映射
 *         "extensions": {}             // 扩展名 → 语言名或 false（禁用），优先于内置映射
 *       }
 *     }
 *   }
 * }
 * ```
 */
import type { ThemeBg, ThemeColor } from '@earendil-works/pi-coding-agent'
import { type Color, parseColor } from '@earendil-works/pi-tui'
import { readExtensionConfig, type SettingsReadOptions } from '../../lib/settings'

const HARD_MAX_TOKENS = 1000

const VALID_THEME_BGS = new Set<string>([
  'selectedBg',
  'searchMatchBg',
  'userMessageBg',
  'customMessageBg',
  'toolPendingBg',
  'toolSuccessBg',
  'toolErrorBg',
])

const VALID_THEME_COLORS = new Set<string>([
  'accent',
  'border',
  'borderAccent',
  'borderMuted',
  'success',
  'error',
  'warning',
  'muted',
  'dim',
  'text',
  'thinkingText',
  'scrollbarTrack',
  'scrollbarThumb',
  'searchMatchText',
  'userMessageText',
  'customMessageText',
  'customMessageLabel',
  'toolTitle',
  'toolOutput',
  'mdHeading',
  'mdLink',
  'mdLinkUrl',
  'mdCode',
  'mdCodeBlock',
  'mdCodeBlockBorder',
  'mdQuote',
  'mdQuoteBorder',
  'mdHr',
  'mdListBullet',
  'toolDiffAdded',
  'toolDiffRemoved',
  'toolDiffContext',
  'syntaxComment',
  'syntaxKeyword',
  'syntaxFunction',
  'syntaxVariable',
  'syntaxString',
  'syntaxNumber',
  'syntaxType',
  'syntaxOperator',
  'syntaxPunctuation',
  'thinkingOff',
  'thinkingMinimal',
  'thinkingLow',
  'thinkingMedium',
  'thinkingHigh',
  'thinkingXhigh',
  'thinkingMax',
  'bashMode',
])

/** 参照 vv-git.nvim 的默认深色配色 */
export const DEFAULT_DARK_HEX = {
  addLine: '#323C33',
  delLine: '#2D1615',
  addWord: '#3E5633',
  delWord: '#621D21',
} as const

export const DEFAULTS: DiffHighlightConfig = {
  enabled: true,
  layout: 'auto',
  splitMinWidth: 110,
  appearance: 'auto',
  cardBg: { kind: 'token', token: 'toolPendingBg' },
  fallbackBg: { kind: 'transparent' },
  fullBleed: true,
  dark: {
    addLine: parseColor(DEFAULT_DARK_HEX.addLine),
    delLine: parseColor(DEFAULT_DARK_HEX.delLine),
    addWord: parseColor(DEFAULT_DARK_HEX.addWord),
    delWord: parseColor(DEFAULT_DARK_HEX.delWord),
  },
  light: {
    addLine: undefined,
    delLine: undefined,
    addWord: undefined,
    delWord: undefined,
    lineMix: 0.12,
    wordMix: 0.28,
  },
  wordDiff: {
    enabled: true,
    minSimilarity: 0.25,
    maxTokens: 240,
    pairing: 'equal',
  },
  tabWidth: 3,
  indentWrappedLines: true,
  syntax: {
    enabled: true,
    plainFg: 'text',
    contextFg: 'toolDiffContext',
    filenames: {},
    extensions: {},
  },
}

/** 读取并归一化 diffHighlight 配置；可传入 raw 覆盖以便单测 */
export function loadConfig(raw?: Record<string, unknown>, options?: SettingsReadOptions): DiffHighlightConfig {
  const cfg = raw ?? readExtensionConfig('diffHighlight', options)
  if (!cfg) return DEFAULTS

  const darkObj = asRecord(cfg.dark)
  const lightObj = asRecord(cfg.light)
  const wordObj = asRecord(cfg.wordDiff)
  const syntaxObj = asRecord(cfg.syntax)

  const cardBg = parseCardBg(cfg.cardBg) ?? DEFAULTS.cardBg
  const fallbackBg = parseFallbackBg(cfg.fallbackBg, cardBg) ?? DEFAULTS.fallbackBg

  return {
    enabled: cfg.enabled !== false,
    layout: parseDiffLayout(cfg.layout) ?? DEFAULTS.layout,
    splitMinWidth: parseIntRange(cfg.splitMinWidth, 60, 300, DEFAULTS.splitMinWidth),
    appearance: parseAppearance(cfg.appearance) ?? DEFAULTS.appearance,
    cardBg,
    fallbackBg,
    fullBleed: cfg.fullBleed !== false,
    dark: {
      addLine: tryParseColor(darkObj?.addLine) ?? DEFAULTS.dark.addLine,
      delLine: tryParseColor(darkObj?.delLine) ?? DEFAULTS.dark.delLine,
      addWord: tryParseColor(darkObj?.addWord) ?? DEFAULTS.dark.addWord,
      delWord: tryParseColor(darkObj?.delWord) ?? DEFAULTS.dark.delWord,
    },
    light: {
      addLine: tryParseColor(lightObj?.addLine),
      delLine: tryParseColor(lightObj?.delLine),
      addWord: tryParseColor(lightObj?.addWord),
      delWord: tryParseColor(lightObj?.delWord),
      lineMix: parseRatio(lightObj?.lineMix, DEFAULTS.light.lineMix),
      wordMix: parseRatio(lightObj?.wordMix, DEFAULTS.light.wordMix),
    },
    wordDiff: {
      enabled: wordObj?.enabled !== false,
      minSimilarity: parseRatio(wordObj?.minSimilarity, DEFAULTS.wordDiff.minSimilarity),
      maxTokens: parseIntRange(wordObj?.maxTokens, 1, HARD_MAX_TOKENS, DEFAULTS.wordDiff.maxTokens),
      pairing: wordObj?.pairing === 'none' ? 'none' : DEFAULTS.wordDiff.pairing,
    },
    tabWidth: parseIntRange(cfg.tabWidth, 1, 16, DEFAULTS.tabWidth),
    indentWrappedLines: cfg.indentWrappedLines !== false,
    syntax: {
      enabled: syntaxObj?.enabled !== false,
      plainFg: parseThemeColor(syntaxObj?.plainFg) ?? DEFAULTS.syntax.plainFg,
      contextFg: parseThemeColor(syntaxObj?.contextFg) ?? DEFAULTS.syntax.contextFg,
      filenames: parseLangMap(syntaxObj?.filenames, false),
      extensions: parseLangMap(syntaxObj?.extensions, true),
    },
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseDiffLayout(value: unknown): DiffLayoutMode | undefined {
  return value === 'auto' || value === 'split' || value === 'unified' ? value : undefined
}

function parseAppearance(value: unknown): AppearanceMode | undefined {
  return value === 'auto' || value === 'dark' || value === 'light' ? value : undefined
}

function tryParseColor(value: unknown): Color | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  try {
    return parseColor(typeof value === 'string' ? value.trim() : value)
  }
  catch {
    return undefined
  }
}

function parseCardBg(value: unknown): CardBgSpec | undefined {
  if (value === 'native') return { kind: 'native' }
  if (value === 'transparent') return { kind: 'transparent' }
  if (typeof value === 'string' && VALID_THEME_BGS.has(value)) {
    return { kind: 'token', token: value as ThemeBg }
  }
  const color = tryParseColor(value)
  if (color) return { kind: 'color', color }
  return undefined
}

function parseFallbackBg(value: unknown, cardBg: CardBgSpec): FallbackBgSpec | undefined {
  if (value === 'transparent') return { kind: 'transparent' }
  if (value === 'card') {
    if (cardBg.kind === 'token' || cardBg.kind === 'color') return cardBg
    return { kind: 'transparent' }
  }
  if (typeof value === 'string' && VALID_THEME_BGS.has(value)) {
    return { kind: 'token', token: value as ThemeBg }
  }
  const color = tryParseColor(value)
  if (color) return { kind: 'color', color }
  return undefined
}

function parseThemeColor(value: unknown): ThemeColor | undefined {
  return typeof value === 'string' && VALID_THEME_COLORS.has(value)
    ? value as ThemeColor
    : undefined
}

function parseRatio(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : fallback
}

function parseIntRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
}

function parseLangMap(value: unknown, stripLeadingDot: boolean): Record<string, string | false> {
  const obj = asRecord(value)
  if (!obj) return {}
  const result: Record<string, string | false> = {}
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    let key = rawKey.trim().toLowerCase()
    if (stripLeadingDot && key.startsWith('.')) key = key.slice(1)
    if (!key) continue
    if (rawVal === false) {
      result[key] = false
    }
    else if (typeof rawVal === 'string' && rawVal.trim()) {
      result[key] = rawVal.trim().toLowerCase()
    }
  }
  return result
}

export type DiffLayoutMode = 'auto' | 'split' | 'unified'

export type AppearanceMode = 'auto' | 'dark' | 'light'

export type WordPairingMode = 'equal' | 'none'

export type CardBgSpec =
  | { kind: 'native' }
  | { kind: 'transparent' }
  | { kind: 'token'; token: ThemeBg }
  | { kind: 'color'; color: Color }

export type FallbackBgSpec =
  | { kind: 'transparent' }
  | { kind: 'token'; token: ThemeBg }
  | { kind: 'color'; color: Color }

export interface DarkPaletteConfig {
  addLine: Color
  delLine: Color
  addWord: Color
  delWord: Color
}

export interface LightPaletteConfig {
  addLine: Color | undefined
  delLine: Color | undefined
  addWord: Color | undefined
  delWord: Color | undefined
  lineMix: number
  wordMix: number
}

export interface WordDiffConfig {
  enabled: boolean
  minSimilarity: number
  maxTokens: number
  pairing: WordPairingMode
}

export interface SyntaxConfig {
  enabled: boolean
  plainFg: ThemeColor
  contextFg: ThemeColor
  filenames: Readonly<Record<string, string | false>>
  extensions: Readonly<Record<string, string | false>>
}

export interface DiffHighlightConfig {
  enabled: boolean
  /**
   * Diff 展示布局策略（auto 按可用宽度自动切换双栏/单栏）
   * @default 'auto'
   */
  layout: DiffLayoutMode
  /**
   * auto 模式下启用双栏 diff 的最小可用宽度（列）
   * @default 110
   */
  splitMinWidth: number
  appearance: AppearanceMode
  cardBg: CardBgSpec
  fallbackBg: FallbackBgSpec
  fullBleed: boolean
  dark: DarkPaletteConfig
  light: LightPaletteConfig
  wordDiff: WordDiffConfig
  tabWidth: number
  indentWrappedLines: boolean
  syntax: SyntaxConfig
}
