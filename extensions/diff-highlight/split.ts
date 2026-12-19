/**
 * 宽度自适应双栏（Side-by-Side）/ 单栏（Unified）Diff 渲染器与可缓存 TUI 组件
 *
 * - 复用 ./render.ts 的解析、按 hunk 语法高亮、词级高亮与无损折行原语
 * - 宽屏（width >= splitMinWidth）自动渲染左右双栏并排 diff，窄屏自动无缝回退为单栏
 * - 双栏模式下在行首尾显式恢复外层背景，避免 Box 的 fullBleed padding 产生左右不对称漏色
 * - 严格保证每条视觉行 visibleWidth <= width，左右栏折行同步对齐且绝不串色
 */
import type { Theme } from '@earendil-works/pi-coding-agent'
import { type Component, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { DEFAULTS as DIFF_DEFAULTS, type DiffHighlightConfig, type DiffLayoutMode } from './config'
import {
  applyInlineBgRanges,
  computeWordDiffRanges,
  type DiffPalette,
  getHighlightGrammarSig,
  highlightParsedLines,
  mapRawRangesToDisplay,
  parseDiffLines,
  type ParsedDiffLine,
  renderHighlightedDiffLines,
  resolveDiffPalette,
  resolveLanguage,
  type TextRange,
  wrapCodeLine,
} from './render'

const MIN_FORCE_SPLIT_WIDTH = 48

/** 根据配置布局与当前可用宽度，推导本次实际生效的 diff 布局 */
export function resolveEffectiveDiffLayout(
  layout: DiffLayoutMode,
  width: number,
  splitMinWidth: number,
): 'split' | 'unified' {
  if (layout === 'unified') return 'unified'
  if (layout === 'split') return width >= MIN_FORCE_SPLIT_WIDTH ? 'split' : 'unified'
  return width >= Math.max(MIN_FORCE_SPLIT_WIDTH, splitMinWidth) ? 'split' : 'unified'
}

/** 渲染自适应宽度的 diff 视觉行，返回渲染行列表与实际采用的布局模式 */
export function renderAdaptiveDiffLines(
  diffText: string,
  filePath: string | undefined,
  theme: Theme,
  width: number,
  options: RenderAdaptiveDiffOptions = {},
): AdaptiveDiffRenderResult {
  const safeWidth = Math.max(1, width)
  const diffConfig = options.diffConfig ?? DIFF_DEFAULTS
  const layoutMode = options.layout ?? diffConfig.layout
  const splitMinWidth = options.splitMinWidth ?? diffConfig.splitMinWidth
  const effectiveLayout = resolveEffectiveDiffLayout(layoutMode, safeWidth, splitMinWidth)
  const palette = options.palette ?? resolveDiffPalette(theme, diffConfig)
  const outerBgRestore = options.outerBgRestore ?? '\x1b[49m'

  if (effectiveLayout === 'unified') {
    const lines = renderHighlightedDiffLines(diffText, filePath, theme, safeWidth, {
      config: diffConfig,
      palette,
      fullBleed: options.fullBleed ?? false,
      outerBgRestore,
    })
    return { layout: 'unified', lines }
  }

  const lines = renderSplitDiffLines(diffText, filePath, theme, safeWidth, diffConfig, palette, outerBgRestore)
  return { layout: 'split', lines }
}

/** 渲染左右双栏并排（Side-by-Side）diff，严格保证每行 visibleWidth <= width */
export function renderSplitDiffLines(
  diffText: string,
  filePath: string | undefined,
  theme: Theme,
  width: number,
  diffConfig: DiffHighlightConfig = DIFF_DEFAULTS,
  palette: DiffPalette | undefined = resolveDiffPalette(theme, diffConfig),
  outerBgRestore = '\x1b[49m',
): string[] {
  const safeWidth = Math.max(MIN_FORCE_SPLIT_WIDTH, width)
  const parsed = parseDiffLines(diffText, diffConfig.tabWidth)
  const lang = resolveLanguage(filePath, diffConfig.syntax)
  const highlighted = highlightParsedLines(parsed, lang, theme, diffConfig.syntax)
  const rows = buildSplitRows(parsed, highlighted, diffConfig)

  let leftNumWidth = 1
  let rightNumWidth = 1
  for (const row of rows) {
    if (row.kind !== 'pair') continue
    if (row.left) leftNumWidth = Math.max(leftNumWidth, row.left.lineNum.length)
    if (row.right) rightNumWidth = Math.max(rightNumWidth, row.right.lineNum.length)
  }

  const sepWidth = 1
  const leftWidth = Math.floor((safeWidth - sepWidth) / 2)
  const rightWidth = safeWidth - sepWidth - leftWidth
  const sep = `${outerBgRestore}${theme.fg('borderMuted', '│')}`
  const emptyLeft = `${outerBgRestore}${' '.repeat(leftWidth)}`
  const emptyRight = `${outerBgRestore}${' '.repeat(rightWidth)}`
  const output: string[] = []

  for (const row of rows) {
    if (row.kind === 'raw') {
      const label = row.raw.trim() || '⋯'
      const line = truncateToWidth(theme.fg(diffConfig.syntax.contextFg, ` ${label}`), safeWidth)
      const pad = Math.max(0, safeWidth - visibleWidth(line))
      output.push(`${outerBgRestore}${line}${' '.repeat(pad)}${outerBgRestore}`)
      continue
    }

    const leftLines = row.left
      ? renderHalfColumn(row.left, leftWidth, leftNumWidth, theme, diffConfig, palette, outerBgRestore)
      : [emptyLeft]
    const rightLines = row.right
      ? renderHalfColumn(row.right, rightWidth, rightNumWidth, theme, diffConfig, palette, outerBgRestore)
      : [emptyRight]

    const maxVisualRows = Math.max(leftLines.length, rightLines.length)
    for (let i = 0; i < maxVisualRows; i++) {
      const l = leftLines[i] ?? emptyLeft
      const r = rightLines[i] ?? emptyRight
      // 行首显式带 outerBgRestore，避免外层 createFullBleedBoxBgFn 误将双栏左色块拉入整行左 padding
      output.push(`${outerBgRestore}${l}${sep}${r}${outerBgRestore}`)
    }
  }

  return output
}

/** 可复用的自适应高亮 diff TUI 组件，按宽度与主题签名缓存结果（兼容 Pi 稳定引用的 theme Proxy） */
export class HighlightedDiff implements Component {
  private cache?: RenderCache

  constructor(
    private diffText: string,
    private filePath: string | undefined,
    private theme: Theme,
    private config: DiffHighlightConfig,
    private palette: DiffPalette,
    private fullBleed: boolean,
    private outerBgRestore: string,
  ) {}

  update(
    diffText: string,
    filePath: string | undefined,
    theme: Theme,
    config: DiffHighlightConfig,
    palette: DiffPalette,
    fullBleed: boolean,
    outerBgRestore: string,
  ): void {
    const paletteChanged = !samePalette(this.palette, palette)
    if (
      this.diffText === diffText
      && this.filePath === filePath
      && this.theme === theme
      && this.config === config
      && !paletteChanged
      && this.fullBleed === fullBleed
      && this.outerBgRestore === outerBgRestore
    ) {
      return
    }
    this.diffText = diffText
    this.filePath = filePath
    this.theme = theme
    this.config = config
    this.palette = palette
    this.fullBleed = fullBleed
    this.outerBgRestore = outerBgRestore
    this.cache = undefined
  }

  render(width: number): readonly string[] {
    // Pi 的全局 theme 为稳定引用的 Proxy，用色值签名感知暗/亮或自定义主题切换
    const themeSig = getThemeSignature(this.theme, this.config)
    const cache = this.cache
    if (cache && cache.width === width && cache.themeSig === themeSig) {
      return cache.lines
    }

    const activePalette = resolveDiffPalette(this.theme, this.config) ?? this.palette
    const { lines } = renderAdaptiveDiffLines(this.diffText, this.filePath, this.theme, width, {
      layout: this.config.layout,
      splitMinWidth: this.config.splitMinWidth,
      diffConfig: this.config,
      palette: activePalette,
      fullBleed: this.fullBleed,
      outerBgRestore: this.outerBgRestore,
    })
    this.cache = { width, themeSig, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

function buildSplitRows(
  parsed: readonly ParsedDiffLine[],
  highlighted: ReadonlyArray<string | undefined>,
  diffConfig: DiffHighlightConfig,
): SplitRow[] {
  const rows: SplitRow[] = []
  let lineDelta = 0
  let i = 0

  while (i < parsed.length) {
    const current = parsed[i]!

    if (current.kind === 'raw') {
      rows.push({ kind: 'raw', raw: current.raw })
      i++
      continue
    }

    if (current.kind === 'context') {
      const oldNum = Number.parseInt(current.lineNum.trim(), 10)
      const leftNumStr = Number.isFinite(oldNum) ? String(oldNum) : current.lineNum.trim()
      const rightNumStr = Number.isFinite(oldNum) ? String(Math.max(1, oldNum + lineDelta)) : leftNumStr
      const styled = highlighted[i]
      rows.push({
        kind: 'pair',
        left: { kind: 'context', lineNum: leftNumStr, content: current.content, styled },
        right: { kind: 'context', lineNum: rightNumStr, content: current.content, styled },
      })
      i++
      continue
    }

    // 收集紧邻的一组 removed 块与 added 块，逐行左右配对
    const removedIndices: number[] = []
    while (i < parsed.length && parsed[i]!.kind === 'removed') {
      removedIndices.push(i)
      i++
    }

    const addedIndices: number[] = []
    while (i < parsed.length && parsed[i]!.kind === 'added') {
      addedIndices.push(i)
      i++
    }

    const canWordPair = diffConfig.wordDiff.enabled
      && diffConfig.wordDiff.pairing !== 'none'
      && removedIndices.length > 0
      && removedIndices.length === addedIndices.length

    const pairCount = Math.max(removedIndices.length, addedIndices.length)
    for (let k = 0; k < pairCount; k++) {
      const rIdx = removedIndices[k]
      const aIdx = addedIndices[k]
      const rLine = rIdx !== undefined ? parsed[rIdx] as CodeLine : undefined
      const aLine = aIdx !== undefined ? parsed[aIdx] as CodeLine : undefined

      let oldRanges: TextRange[] | undefined
      let newRanges: TextRange[] | undefined
      if (canWordPair && rLine && aLine) {
        const computed = computeWordDiffRanges(rLine.rawContent, aLine.rawContent, diffConfig.wordDiff)
        const mappedOld = mapRawRangesToDisplay(rLine.rawContent, computed.oldRanges, diffConfig.tabWidth)
        const mappedNew = mapRawRangesToDisplay(aLine.rawContent, computed.newRanges, diffConfig.tabWidth)
        if (mappedOld.length > 0) oldRanges = mappedOld
        if (mappedNew.length > 0) newRanges = mappedNew
      }

      rows.push({
        kind: 'pair',
        left: rLine
          ? {
            kind: 'removed',
            lineNum: rLine.lineNum.trim(),
            content: rLine.content,
            styled: highlighted[rIdx!],
            wordRanges: oldRanges,
          }
          : undefined,
        right: aLine
          ? {
            kind: 'added',
            lineNum: aLine.lineNum.trim(),
            content: aLine.content,
            styled: highlighted[aIdx!],
            wordRanges: newRanges,
          }
          : undefined,
      })
    }

    lineDelta += addedIndices.length - removedIndices.length
  }

  return rows
}

function renderHalfColumn(
  cell: SplitCell,
  colWidth: number,
  numWidth: number,
  theme: Theme,
  diffConfig: DiffHighlightConfig,
  palette: DiffPalette | undefined,
  outerBgRestore: string,
): string[] {
  const prefix = cell.kind === 'added' ? '+' : cell.kind === 'removed' ? '-' : ' '
  const paddedNum = cell.lineNum.padStart(numWidth, ' ')
  const gutterRaw = `${prefix}${paddedNum} `
  const gutterWidth = visibleWidth(gutterRaw)
  const gutterColor = cell.kind === 'added'
    ? 'toolDiffAdded'
    : cell.kind === 'removed'
    ? 'toolDiffRemoved'
    : diffConfig.syntax.contextFg
  const gutterStyled = theme.fg(gutterColor, gutterRaw)

  const lineBg = cell.kind === 'added'
    ? palette?.addedLineBg
    : cell.kind === 'removed'
    ? palette?.removedLineBg
    : undefined
  const wordBg = cell.kind === 'added'
    ? palette?.addedWordBg
    : cell.kind === 'removed'
    ? palette?.removedWordBg
    : undefined

  let styledCode = cell.styled ?? theme.fg(
    cell.kind === 'context' ? diffConfig.syntax.contextFg : diffConfig.syntax.plainFg,
    cell.content,
  )
  if (cell.wordRanges && cell.wordRanges.length > 0 && lineBg && wordBg) {
    styledCode = applyInlineBgRanges(styledCode, cell.wordRanges, wordBg, lineBg)
  }

  let visualRows: string[]
  if (colWidth <= gutterWidth) {
    visualRows = wrapCodeLine(gutterStyled + styledCode, colWidth, colWidth)
  }
  else {
    const indentContinuation = diffConfig.indentWrappedLines && colWidth > gutterWidth + 4
    const firstCodeWidth = colWidth - gutterWidth
    const nextCodeWidth = indentContinuation ? firstCodeWidth : colWidth
    const continuationPrefix = indentContinuation ? ' '.repeat(gutterWidth) : ''
    const wrapped = wrapCodeLine(styledCode, firstCodeWidth, nextCodeWidth)
    visualRows = wrapped.map((row, idx) => (idx === 0 ? gutterStyled : continuationPrefix) + row)
  }

  return visualRows.map((combined) => {
    const clipped = visibleWidth(combined) > colWidth ? truncateToWidth(combined, colWidth) : combined
    const padNeeded = Math.max(0, colWidth - visibleWidth(clipped))
    if (!lineBg) {
      return `${outerBgRestore}${clipped}\x1b[22;23;24;27;29;39m${outerBgRestore}${' '.repeat(padNeeded)}`
    }
    return `${lineBg}${clipped}\x1b[22;23;24;27;29;39m${lineBg}${' '.repeat(padNeeded)}${outerBgRestore}`
  })
}

function samePalette(a: DiffPalette, b: DiffPalette): boolean {
  return (
    a.addedLineBg === b.addedLineBg
    && a.addedWordBg === b.addedWordBg
    && a.removedLineBg === b.removedLineBg
    && a.removedWordBg === b.removedWordBg
  )
}

function getThemeSignature(theme: Theme, config: DiffHighlightConfig): string {
  const getFgAnsi = (theme as Partial<Theme>).getFgAnsi
  const getColorMode = (theme as Partial<Theme>).getColorMode
  const appearance = (theme as Partial<Theme>).appearance ?? ''
  const mode = typeof getColorMode === 'function' ? getColorMode.call(theme) : ''
  const kw = typeof getFgAnsi === 'function' ? getFgAnsi.call(theme, 'syntaxKeyword') : ''
  const txt = typeof getFgAnsi === 'function' ? getFgAnsi.call(theme, config.syntax.plainFg) : ''
  const add = typeof getFgAnsi === 'function' ? getFgAnsi.call(theme, 'toolDiffAdded') : ''
  const del = typeof getFgAnsi === 'function' ? getFgAnsi.call(theme, 'toolDiffRemoved') : ''
  return `${appearance}|${mode}|${kw}|${txt}|${add}|${del}|${getHighlightGrammarSig()}`
}

export type { DiffLayoutMode }

export interface RenderAdaptiveDiffOptions {
  /**
   * 布局策略（默认读取 diffConfig.layout）
   * @default 'auto'
   */
  layout?: DiffLayoutMode
  /**
   * auto 模式下启用双栏 diff 的最小可用宽度（默认读取 diffConfig.splitMinWidth）
   * @default 110
   */
  splitMinWidth?: number
  diffConfig?: DiffHighlightConfig
  palette?: DiffPalette
  /**
   * 单栏回退时是否启用全宽铺底（交给外层 Box bgFn 铺满 padding）
   * @default false
   */
  fullBleed?: boolean
  /**
   * 行尾恢复的外层背景 ANSI
   * @default '\x1b[49m'
   */
  outerBgRestore?: string
}

export interface AdaptiveDiffRenderResult {
  layout: 'split' | 'unified'
  lines: string[]
}

type CodeLine = Extract<ParsedDiffLine, { kind: 'added' | 'removed' | 'context' }>

interface SplitCell {
  kind: 'added' | 'removed' | 'context'
  lineNum: string
  content: string
  styled?: string
  wordRanges?: TextRange[]
}

type SplitRow =
  | { kind: 'raw'; raw: string }
  | { kind: 'pair'; left?: SplitCell; right?: SplitCell }

type RenderCache = {
  width: number
  themeSig: string
  lines: string[]
}
