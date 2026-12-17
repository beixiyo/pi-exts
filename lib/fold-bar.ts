/**
 * 折叠条与展开清单的共享视觉样式工具（供 tool-group 与 acp 复用）
 *
 * - 支持主题背景 token、任意颜色值（#RRGGBB / oklch / okhsl）与 transparent
 * - 全宽铺底并修复内部 SGR reset 造成的背景断层，保证整行齐边不断色
 * - 统一复用 vv-icons.nvim 的折叠箭头与语义状态符
 */
import type { Theme, ThemeBg, ThemeColor } from '@earendil-works/pi-coding-agent'
import { backgroundAnsi, type Color, parseColor, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { uiIcon } from './tool-icons'

const VALID_THEME_BGS = new Set<string>([
  'selectedBg',
  'searchMatchBg',
  'userMessageBg',
  'customMessageBg',
  'toolPendingBg',
  'toolSuccessBg',
  'toolErrorBg',
])

const SGR_RE = /\x1b\[([0-9;]*)m/g

/** 解析配置中的背景色声明：支持主题 token、颜色值或 'transparent' */
export function parseBgSpec(value: unknown): BgSpec | undefined {
  if (value === 'transparent') return { kind: 'transparent' }
  if (typeof value === 'string' && VALID_THEME_BGS.has(value)) {
    return { kind: 'token', token: value as ThemeBg }
  }
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  try {
    const color = parseColor(typeof value === 'string' ? value.trim() : value)
    return { kind: 'color', color }
  }
  catch {
    return undefined
  }
}

/** 将 BgSpec 解析为终端背景 ANSI 转义序列；透明或不可用时返回 null */
export function resolveBgAnsi(theme: Theme, spec: BgSpec): string | null {
  if (spec.kind === 'transparent') return null
  if (spec.kind === 'color') {
    const getColorMode = (theme as Partial<Theme>).getColorMode
    const mode = typeof getColorMode === 'function' ? getColorMode.call(theme) : 'truecolor'
    return backgroundAnsi(spec.color, mode)
  }

  const getBgAnsi = (theme as Partial<Theme>).getBgAnsi
  if (typeof getBgAnsi === 'function') {
    const ansi = getBgAnsi.call(theme, spec.token)
    return ansi || null
  }

  const bgFn = (theme as Partial<Theme>).bg
  if (typeof bgFn === 'function') {
    const sample = bgFn.call(theme, spec.token, ' ')
    const match = /^((?:\x1b\[[0-9;]*m)+) /.exec(sample)
    if (match?.[1]) return match[1]
  }
  return null
}

/**
 * 将单行内容按宽度裁剪后铺满全宽背景色；
 * 修复内嵌 \x1b[0m / \x1b[49m 导致的背景断层，并在行尾干净关闭背景
 */
export function paintFullWidthBar(content: string, width: number, bgAnsi: string | null): string {
  if (width <= 0) return ''
  const clipped = visibleWidth(content) > width ? truncateToWidth(content, width) : content
  if (!bgAnsi) return clipped

  const pad = Math.max(0, width - visibleWidth(clipped))
  const patched = clipped.replace(SGR_RE, (seq, params: string) =>
    resetsBackground(params) ? `${seq}${bgAnsi}` : seq,
  )
  return `${bgAnsi}${patched}${' '.repeat(pad)}\x1b[49m`
}

/** 渲染带上下内边距与左侧导轨的全宽折叠条，返回 paddingTop + 1 + paddingBottom 行 */
export function paintPaddedFoldBar(
  content: string,
  width: number,
  bgAnsi: string | null,
  options: { rail?: string; paddingTop?: number; paddingBottom?: number } = {},
): string[] {
  if (width <= 0) return []

  const top = Math.max(0, options.paddingTop ?? 0)
  const bottom = Math.max(0, options.paddingBottom ?? 0)
  const padLine = paintFullWidthBar(options.rail ?? '', width, bgAnsi)
  const lines: string[] = []

  for (let i = 0; i < top; i++) lines.push(padLine)
  lines.push(paintFullWidthBar(content, width, bgAnsi))
  for (let i = 0; i < bottom; i++) lines.push(padLine)

  return lines
}

/** 折叠/展开箭头（优先 vv-icons 的 fold_open / fold_closed，无图标模式降级 v / >） */
export function foldChevron(expanded: boolean, showIcons: boolean, theme: Theme): string {
  if (!showIcons) return theme.fg('muted', expanded ? 'v' : '>')
  const glyph = expanded ? (uiIcon('fold_open')?.glyph ?? '▾') : (uiIcon('fold_closed')?.glyph ?? '▸')
  return theme.fg('muted', glyph)
}

/** 工具/分组语义状态符号 */
export function foldStatusGlyph(status: FoldStatus, theme: Theme): string {
  if (status === 'running') return theme.fg('warning', '◐')
  if (status === 'error') return theme.fg('error', '✗')
  return theme.fg('success', '✓')
}

/** 标题栏左侧强调竖条 */
export function foldHeaderRail(color: ThemeColor, theme: Theme): string {
  return theme.fg(color, '▎')
}

/** 展开清单左侧柔和导轨 */
export function foldListRail(theme: Theme): string {
  return theme.fg('borderMuted', '│')
}

/** 标题栏默认强调色：出错红、运行黄、正常 accent */
export function foldHeaderAccent(status: FoldStatus): ThemeColor {
  if (status === 'error') return 'error'
  if (status === 'running') return 'warning'
  return 'accent'
}

function resetsBackground(params: string): boolean {
  if (params === '') return true
  const codes = params.split(';')
  for (let i = 0; i < codes.length; i++) {
    const code = Number(codes[i])
    if (code === 0 || code === 49) return true
    if (code === 38 || code === 48 || code === 58) {
      const mode = Number(codes[i + 1])
      i += mode === 2 ? 4 : mode === 5 ? 2 : 0
    }
  }
  return false
}

export type FoldStatus = 'running' | 'ok' | 'error'

export type BgSpec =
  | { kind: 'transparent' }
  | { kind: 'token'; token: ThemeBg }
  | { kind: 'color'; color: Color }
