import { getLanguageFromPath, highlightCode, type Theme, type ThemeColor } from '@earendil-works/pi-coding-agent'
import { backgroundAnsi, mixColors, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { basename } from 'node:path'
import { type CardBgSpec, DEFAULTS, type DiffHighlightConfig, type FallbackBgSpec, type SyntaxConfig, type WordDiffConfig } from './config'

const ANSI_CSI_RE = /^\x1b\[([0-9;]*)([A-Za-z])/
const UNSAFE_CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
const ASCII_WORD_RE = /^[A-Za-z0-9_$]$/
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const EXTRA_FILE_LANGS: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  '.zshrc': 'bash',
  '.zshenv': 'bash',
  '.zprofile': 'bash',
  '.bashrc': 'bash',
  '.bash_profile': 'bash',
  '.profile': 'bash',
}

const EXTRA_EXT_LANGS: Record<string, string> = {
  mts: 'typescript',
  cts: 'typescript',
  vue: 'xml',
  svelte: 'xml',
  jsonc: 'json',
  json5: 'json',
  env: 'ini',
  ini: 'ini',
  properties: 'ini',
  conf: 'ini',
  cfg: 'ini',
}

let lazyGrammarsReady = false

/**
 * 探测 Pi 异步懒加载的完整 highlight.js 语法包（含 html/xml/css/ini/yaml 等）是否已就绪；
 * 供组件缓存签名使用，避免首帧缓存未高亮结果后一直不刷新
 */
export function getHighlightGrammarSig(): string {
  if (lazyGrammarsReady) return 'all'
  try {
    const probe = highlightCode('<a>', 'xml')[0] ?? ''
    // 未注册 xml 时 highlightCode 整行返回单段 mdCodeBlock，注册后会拆成多段不同 SGR
    if ((probe.match(/\x1b\[[0-9;]*m/g) ?? []).length >= 4) {
      lazyGrammarsReady = true
      return 'all'
    }
  }
  catch {
    // 主题未初始化时保持 eager，等首次渲染后再探测
  }
  return 'eager'
}

/** 清理输入文本中的终端转义序列与非 Tab 控制字符，建立安全的渲染边界 */
export function sanitizeInputText(raw: string): string {
  const withoutEscapes = stripTerminalSequences(raw)
  return withoutEscapes.replace(UNSAFE_CTRL_RE, ' ')
}

/**
 * 推断 highlight.js 语言标识，优先级：
 * 用户 filenames > 用户 extensions > Pi 内置映射 > 扩展补充映射；
 * 用户映射设为 false 时显式禁用高亮
 */
export function resolveLanguage(
  filePath?: string,
  syntax: SyntaxConfig = DEFAULTS.syntax,
): string | undefined {
  if (!filePath || !syntax.enabled) return undefined

  const base = basename(filePath).toLowerCase()
  if (base in syntax.filenames) {
    const mapped = syntax.filenames[base]
    return mapped === false ? undefined : mapped
  }

  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot + 1) : undefined
  if (ext && ext in syntax.extensions) {
    const mapped = syntax.extensions[ext]
    return mapped === false ? undefined : mapped
  }

  const builtin = getLanguageFromPath(filePath)
  if (builtin) return builtin

  if (EXTRA_FILE_LANGS[base]) return EXTRA_FILE_LANGS[base]
  if (base === '.env' || base.startsWith('.env.')) return 'ini'
  if (base.startsWith('dockerfile.')) return 'dockerfile'
  if (ext && EXTRA_EXT_LANGS[ext]) return EXTRA_EXT_LANGS[ext]
  return undefined
}

/** 解析 edit 工具生成的 diff 行（先净化终端控制序列，同时保留原 Tab 与展开后的显示文本） */
export function parseDiffLines(diffText: string, tabWidth = DEFAULTS.tabWidth): ParsedDiffLine[] {
  const tabSpaces = ' '.repeat(Math.max(1, tabWidth))
  return diffText.split('\n').map((rawLine) => {
    const clean = sanitizeInputText(rawLine.replace(/\r$/, ''))
    const match = /^([+-\s])(\s*\d*)\s(.*)$/.exec(clean)
    if (!match) return { kind: 'raw', raw: clean.replace(/\t/g, tabSpaces) }

    const prefix = match[1]!
    const lineNum = match[2]!
    const rawContent = match[3]!
    if (lineNum.trim() === '') return { kind: 'raw', raw: clean.replace(/\t/g, tabSpaces) }

    const content = rawContent.replace(/\t/g, tabSpaces)
    if (prefix === '+') return { kind: 'added', lineNum, rawContent, content }
    if (prefix === '-') return { kind: 'removed', lineNum, rawContent, content }
    return { kind: 'context', lineNum, rawContent, content }
  })
}

/**
 * 计算单行修改的词级变动区间（grapheme 安全，不会切开代理对/Emoji/组合字符；
 * 对单侧超长与大矩阵有硬保护，绝不抛出 RangeError）
 */
export function computeWordDiffRanges(
  oldText: string,
  newText: string,
  options: WordDiffConfig = DEFAULTS.wordDiff,
): WordDiffRanges {
  if (!options.enabled || oldText === newText) return { oldRanges: [], newRanges: [] }

  // 仅剥离公共 ASCII 缩进，避免行首改动把共同缩进标亮，且绝不切开代理对
  let indentLen = 0
  while (
    indentLen < oldText.length
    && indentLen < newText.length
    && oldText[indentLen] === newText[indentLen]
    && (oldText[indentLen] === ' ' || oldText[indentLen] === '\t')
  ) {
    indentLen++
  }

  const oldRest = oldText.slice(indentLen)
  const newRest = newText.slice(indentLen)
  const oldTokens = tokenizeGraphemeSafe(oldRest, indentLen)
  const newTokens = tokenizeGraphemeSafe(newRest, indentLen)
  if (oldTokens.length === 0 && newTokens.length === 0) return { oldRanges: [], newRanges: [] }

  let prefix = 0
  while (
    prefix < oldTokens.length
    && prefix < newTokens.length
    && oldTokens[prefix]!.text === newTokens[prefix]!.text
  ) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldTokens.length - prefix
    && suffix < newTokens.length - prefix
    && oldTokens[oldTokens.length - 1 - suffix]!.text === newTokens[newTokens.length - 1 - suffix]!.text
  ) {
    suffix++
  }

  const oldMidLen = oldTokens.length - prefix - suffix
  const newMidLen = newTokens.length - prefix - suffix

  let matchedChars = 0
  for (let i = 0; i < prefix; i++) matchedChars += nonWsLength(oldTokens[i]!.text)
  for (let i = 0; i < suffix; i++) matchedChars += nonWsLength(oldTokens[oldTokens.length - 1 - i]!.text)

  const oldChanged: TextRange[] = []
  const newChanged: TextRange[] = []

  if (oldMidLen === 0 && newMidLen > 0) {
    // 单侧纯新增：O(1) 构造单个连续区间，不进入 LCS，避免超长行栈溢出
    newChanged.push({
      start: newTokens[prefix]!.start,
      end: newTokens[prefix + newMidLen - 1]!.end,
    })
  }
  else if (newMidLen === 0 && oldMidLen > 0) {
    // 单侧纯删除：O(1) 构造单个连续区间
    oldChanged.push({
      start: oldTokens[prefix]!.start,
      end: oldTokens[prefix + oldMidLen - 1]!.end,
    })
  }
  else if (oldMidLen > 0 && newMidLen > 0) {
    const budget = options.maxTokens
    if (oldMidLen > budget || newMidLen > budget || oldMidLen * newMidLen > budget * budget) {
      // 超出词级预算时降级为行级高亮，避免大矩阵耗时或涂满噪声
      return { oldRanges: [], newRanges: [] }
    }
    const oldMid = oldTokens.slice(prefix, prefix + oldMidLen)
    const newMid = newTokens.slice(prefix, prefix + newMidLen)
    const matched = lcsDiff(oldMid, newMid)
    matchedChars += matched.matchedNonWsChars
    for (const r of matched.oldChanged) oldChanged.push(r)
    for (const r of matched.newChanged) newChanged.push(r)
  }

  const totalNonWs = Math.max(nonWsLength(oldRest), nonWsLength(newRest))
  if (totalNonWs > 0 && matchedChars / totalNonWs < options.minSimilarity) {
    return { oldRanges: [], newRanges: [] }
  }

  return {
    oldRanges: mergeRanges(oldChanged),
    newRanges: mergeRanges(newChanged),
  }
}

/** 将未展开 Tab 的原文区间精确映射到展开 Tab 后的显示文本 UTF-16 偏移 */
export function mapRawRangesToDisplay(
  rawText: string,
  ranges: readonly TextRange[],
  tabWidth: number,
): TextRange[] {
  if (ranges.length === 0 || !rawText.includes('\t')) return [...ranges]
  const width = Math.max(1, tabWidth)
  const map = new Int32Array(rawText.length + 1)
  let disp = 0
  for (let i = 0; i < rawText.length; i++) {
    map[i] = disp
    disp += rawText[i] === '\t' ? width : 1
  }
  map[rawText.length] = disp

  return ranges.map((r) => ({
    start: map[Math.min(r.start, rawText.length)]!,
    end: map[Math.min(r.end, rawText.length)]!,
  }))
}

/** 在带 ANSI 前景色的单行字符串上叠加词级背景区间（按 grapheme 步进，不破坏代理对与已有语法前景） */
export function applyInlineBgRanges(
  ansiLine: string,
  ranges: readonly TextRange[],
  wordBgAnsi: string,
  lineBgAnsi: string,
): string {
  if (ranges.length === 0 || !wordBgAnsi) return ansiLine

  let out = ''
  let i = 0
  let plainPos = 0
  let rangeIdx = 0
  let inRange = false

  while (i < ansiLine.length) {
    if (ansiLine[i] === '\x1b') {
      const csi = ANSI_CSI_RE.exec(ansiLine.slice(i))
      if (csi) {
        out += csi[0]
        i += csi[0].length
        continue
      }
    }

    // 收集到下一个 ESC 之前的纯文本段，按 grapheme 切分，确保不在字素簇内部插入 ANSI
    let nextEsc = ansiLine.indexOf('\x1b', i)
    if (nextEsc === -1) nextEsc = ansiLine.length
    const chunk = ansiLine.slice(i, nextEsc)
    i = nextEsc

    for (const { segment } of GRAPHEME_SEGMENTER.segment(chunk)) {
      const segStart = plainPos
      const segEnd = plainPos + segment.length

      while (rangeIdx < ranges.length && ranges[rangeIdx]!.end <= segStart) {
        if (inRange) {
          out += lineBgAnsi
          inRange = false
        }
        rangeIdx++
      }

      const current = ranges[rangeIdx]
      const overlaps = Boolean(current && segStart < current.end && segEnd > current.start)

      if (overlaps && !inRange) {
        out += wordBgAnsi
        inRange = true
      }
      else if (!overlaps && inRange) {
        out += lineBgAnsi
        inRange = false
      }

      out += segment
      plainPos = segEnd

      if (inRange && current && plainPos >= current.end) {
        out += lineBgAnsi
        inRange = false
        rangeIdx++
      }
    }
  }

  if (inRange) out += lineBgAnsi
  return out
}

/** 按配置与当前主题生成 diff 背景色板 */
export function resolveDiffPalette(
  theme: Theme,
  config: DiffHighlightConfig = DEFAULTS,
): DiffPalette | undefined {
  const colors = (theme as Partial<Theme>).colors
  const getColorMode = (theme as Partial<Theme>).getColorMode
  if (!colors || typeof getColorMode !== 'function') return undefined

  const mode = getColorMode.call(theme)
  const effectiveAppearance = config.appearance === 'auto'
    ? ((theme as Partial<Theme>).appearance === 'light' ? 'light' : 'dark')
    : config.appearance

  if (effectiveAppearance === 'dark') {
    return {
      addedLineBg: backgroundAnsi(config.dark.addLine, mode),
      addedWordBg: backgroundAnsi(config.dark.addWord, mode),
      removedLineBg: backgroundAnsi(config.dark.delLine, mode),
      removedWordBg: backgroundAnsi(config.dark.delWord, mode),
    }
  }

  const baseBg = colors.toolPendingBg ?? colors.toolSuccessBg
  const added = colors.toolDiffAdded
  const removed = colors.toolDiffRemoved
  if (!baseBg || !added || !removed) return undefined

  return {
    addedLineBg: backgroundAnsi(
      config.light.addLine ?? mixColors(baseBg, added, config.light.lineMix, 'srgb'),
      mode,
    ),
    addedWordBg: backgroundAnsi(
      config.light.addWord ?? mixColors(baseBg, added, config.light.wordMix, 'srgb'),
      mode,
    ),
    removedLineBg: backgroundAnsi(
      config.light.delLine ?? mixColors(baseBg, removed, config.light.lineMix, 'srgb'),
      mode,
    ),
    removedWordBg: backgroundAnsi(
      config.light.delWord ?? mixColors(baseBg, removed, config.light.wordMix, 'srgb'),
      mode,
    ),
  }
}

/** 将 CardBgSpec / FallbackBgSpec 解析为实际背景 ANSI（null 表示透明，undefined 表示沿用原生） */
export function resolveContainerBgAnsi(
  theme: Theme,
  spec: CardBgSpec | FallbackBgSpec,
): string | null | undefined {
  if (spec.kind === 'native') return undefined
  if (spec.kind === 'transparent') return null
  if (spec.kind === 'token') {
    const getBgAnsi = (theme as Partial<Theme>).getBgAnsi
    return typeof getBgAnsi === 'function' ? getBgAnsi.call(theme, spec.token) : null
  }
  const getColorMode = (theme as Partial<Theme>).getColorMode
  return typeof getColorMode === 'function' ? backgroundAnsi(spec.color, getColorMode.call(theme)) : null
}

/**
 * 为 Box 创建支持全宽 diff 背景铺满的 bgFn：
 * - neutralBgAnsi 为 null 时普通行透明（绝不用 undefined 触发默认值的隐式回退）
 * - fullBleed 为 true 时，将 diff 增/删行左侧 padding 移入行背景内部，并让右侧 padding 继承行背景
 */
export function createFullBleedBoxBgFn(
  palette: DiffPalette,
  neutralBgAnsi: string | null,
  fullBleed: boolean,
): (paddedLine: string) => string {
  const lineBgs = fullBleed ? [palette.addedLineBg, palette.removedLineBg] : []
  return (paddedLine: string) => {
    if (lineBgs.length > 0) {
      let leadSpaces = 0
      while (leadSpaces < paddedLine.length && paddedLine[leadSpaces] === ' ') leadSpaces++

      for (const bg of lineBgs) {
        if (paddedLine.startsWith(bg, leadSpaces)) {
          const rest = paddedLine.slice(leadSpaces + bg.length)
          return `${bg}${' '.repeat(leadSpaces)}${rest}\x1b[49m`
        }
      }
    }

    return neutralBgAnsi ? `${neutralBgAnsi}${paddedLine}\x1b[49m` : paddedLine
  }
}

/**
 * 保留空白、grapheme 安全且追踪 ANSI SGR 状态的无损代码折行器：
 * - 不做 trimEnd()，完整保留前导缩进、行尾空格与纯空格改动
 * - 严格保证每条输出行 visibleWidth <= 对应行可用宽度（含极窄宽度 1..5 与宽字符场景）
 */
export function wrapCodeLine(ansiLine: string, firstWidth: number, nextWidth: number): string[] {
  const maxFirst = Math.max(1, firstWidth)
  const maxNext = Math.max(1, nextWidth)
  if (!ansiLine) return ['']

  const state: SgrState = {}
  const lines: string[] = []
  let current = ''
  let currentWidth = 0
  let limit = maxFirst

  const flushLine = () => {
    lines.push(current + closeSgrState(state))
    current = openSgrState(state)
    currentWidth = 0
    limit = maxNext
  }

  let i = 0
  while (i < ansiLine.length) {
    if (ansiLine[i] === '\x1b') {
      const csi = ANSI_CSI_RE.exec(ansiLine.slice(i))
      if (csi) {
        current += csi[0]
        if (csi[2] === 'm') updateSgrState(state, csi[1] ?? '')
        i += csi[0].length
        continue
      }
    }

    let nextEsc = ansiLine.indexOf('\x1b', i)
    if (nextEsc === -1) nextEsc = ansiLine.length
    const chunk = ansiLine.slice(i, nextEsc)
    i = nextEsc

    for (const { segment } of GRAPHEME_SEGMENTER.segment(chunk)) {
      const segW = visibleWidth(segment)
      if (segW > limit) {
        // 极端宽度（例如 1 列放 2 列宽字符）：若当前行已有内容先换行；若单字符仍超过极限，用单列空格兜底防止越界
        if (currentWidth > 0) flushLine()
        if (segW > limit) {
          current += ' '
          currentWidth += 1
          continue
        }
      }
      else if (currentWidth + segW > limit && currentWidth > 0) {
        flushLine()
      }
      current += segment
      currentWidth += segW
    }
  }

  lines.push(current)
  return lines
}

/** 渲染带语法高亮与行/词背景的 diff 视觉行，严格保证每行 visibleWidth <= width */
export function renderHighlightedDiffLines(
  diffText: string,
  filePath: string | undefined,
  theme: Theme,
  width: number,
  options: RenderHighlightedDiffOptions = {},
): string[] {
  const safeWidth = Math.max(1, width)
  const config = options.config ?? DEFAULTS
  const palette = options.palette ?? resolveDiffPalette(theme, config)
  const parsed = parseDiffLines(diffText, config.tabWidth)
  const lang = resolveLanguage(filePath, config.syntax)
  const highlighted = highlightParsedLines(parsed, lang, theme, config.syntax)
  const wordRanges = computeAllWordRanges(parsed, config.wordDiff, config.tabWidth)
  const fullBleed = options.fullBleed ?? config.fullBleed
  const outerBgRestore = options.outerBgRestore ?? '\x1b[49m'
  const output: string[] = []

  for (let i = 0; i < parsed.length; i++) {
    const line = parsed[i]!
    if (line.kind === 'raw') {
      const wrapped = wrapCodeLine(theme.fg(config.syntax.contextFg, line.raw), safeWidth, safeWidth)
      for (const row of wrapped) output.push(row)
      continue
    }

    const prefixChar = line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '
    const gutterRaw = `${prefixChar}${line.lineNum} `
    const gutterWidth = visibleWidth(gutterRaw)
    const gutterColor = line.kind === 'added'
      ? 'toolDiffAdded'
      : line.kind === 'removed'
      ? 'toolDiffRemoved'
      : config.syntax.contextFg
    const gutterStyled = theme.fg(gutterColor, gutterRaw)

    const lineBg = line.kind === 'added'
      ? palette?.addedLineBg
      : line.kind === 'removed'
      ? palette?.removedLineBg
      : undefined
    const wordBg = line.kind === 'added'
      ? palette?.addedWordBg
      : line.kind === 'removed'
      ? palette?.removedWordBg
      : undefined

    let styledCode = highlighted[i] ?? theme.fg(
      line.kind === 'context' ? config.syntax.contextFg : config.syntax.plainFg,
      line.content,
    )
    const ranges = wordRanges.get(i)
    if (ranges && ranges.length > 0 && lineBg && wordBg) {
      styledCode = applyInlineBgRanges(styledCode, ranges, wordBg, lineBg)
    }

    let visualRows: string[]
    if (safeWidth <= gutterWidth) {
      // 极窄终端：整体按 safeWidth 折行，确保绝不突破宽度
      visualRows = wrapCodeLine(gutterStyled + styledCode, safeWidth, safeWidth)
    }
    else {
      const indentContinuation = config.indentWrappedLines && safeWidth > gutterWidth + 4
      const firstCodeWidth = safeWidth - gutterWidth
      const nextCodeWidth = indentContinuation ? firstCodeWidth : safeWidth
      const continuationPrefix = indentContinuation ? ' '.repeat(gutterWidth) : ''
      const wrappedCode = wrapCodeLine(styledCode, firstCodeWidth, nextCodeWidth)
      visualRows = wrappedCode.map((visualCode, idx) => (idx === 0 ? gutterStyled : continuationPrefix) + visualCode)
    }

    for (const combined of visualRows) {
      if (!lineBg || !palette) {
        output.push(combined)
        continue
      }

      const padNeeded = Math.max(0, safeWidth - visibleWidth(combined))
      const lineEnd = fullBleed ? '' : outerBgRestore
      output.push(`${lineBg}${combined}\x1b[22;23;24;27;29;39m${lineBg}${' '.repeat(padNeeded)}${lineEnd}`)
    }
  }

  return output
}

export function highlightParsedLines(
  parsed: readonly ParsedDiffLine[],
  lang: string | undefined,
  theme: Theme,
  syntax: SyntaxConfig,
): Array<string | undefined> {
  const result = new Array<string | undefined>(parsed.length)

  if (!lang || !syntax.enabled) {
    for (let i = 0; i < parsed.length; i++) {
      const line = parsed[i]!
      if (line.kind === 'raw') continue
      result[i] = theme.fg(line.kind === 'context' ? syntax.contextFg : syntax.plainFg, line.content)
    }
    return result
  }

  // 按 hunk 分别拼装旧版本（context + removed）与新版本（context + added）整块高亮：
  // - 仅当 hunk 存在 removed 行时才高亮旧版本
  // - 仅当 hunk 存在 added 或 context 行时才高亮新版本
  // - 省略分隔行（raw）自然断开 hunk
  let i = 0
  while (i < parsed.length) {
    if (parsed[i]!.kind === 'raw') {
      i++
      continue
    }

    const oldIndices: number[] = []
    const oldLines: string[] = []
    const newIndices: number[] = []
    const newLines: string[] = []
    let hasRemoved = false
    let hasNewOrContext = false

    while (i < parsed.length && parsed[i]!.kind !== 'raw') {
      const line = parsed[i] as CodeDiffLine
      if (line.kind === 'context' || line.kind === 'removed') {
        oldIndices.push(i)
        oldLines.push(line.content)
        if (line.kind === 'removed') hasRemoved = true
      }
      if (line.kind === 'context' || line.kind === 'added') {
        newIndices.push(i)
        newLines.push(line.content)
        hasNewOrContext = true
      }
      i++
    }

    if (hasRemoved) {
      const highlightedOld = safeHighlightHunk(oldLines, lang, theme, syntax)
      for (let k = 0; k < oldIndices.length; k++) {
        const idx = oldIndices[k]!
        if (parsed[idx]!.kind === 'removed') {
          result[idx] = highlightedOld[k]
        }
      }
    }

    if (hasNewOrContext) {
      const highlightedNew = safeHighlightHunk(newLines, lang, theme, syntax, syntax.contextFg, newIndices, parsed)
      for (let k = 0; k < newIndices.length; k++) {
        const idx = newIndices[k]!
        result[idx] = highlightedNew[k]
      }
    }
  }

  return result
}

function safeHighlightHunk(
  lines: readonly string[],
  lang: string,
  theme: Theme,
  syntax: SyntaxConfig,
  contextFg?: SyntaxConfig['contextFg'],
  indices?: readonly number[],
  parsed?: readonly ParsedDiffLine[],
): string[] {
  // Pi 的 buildCliHighlightTheme 未映射 markdown 的 section/bullet/code/quote 等 scope，
  // 直接用 Pi 主题自带的 md* 语义色做零依赖无损高亮（同时不依赖懒加载语法包）
  if (lang === 'markdown') {
    return highlightMarkdownHunk(lines, theme, syntax, contextFg, indices, parsed)
  }

  // html/xml 的 diff hunk 若落在 <script>/<style> 内部（开口标签不在上下文行内），
  // highlight.js 会把整段当普通 HTML 正文而不着色；识别后改用内嵌语言高亮
  const effectiveLang = (lang === 'html' || lang === 'xml')
    ? (inferEmbeddedMarkupLang(lines) ?? lang)
    : lang

  return highlightWithHljs(lines, effectiveLang, theme, syntax.plainFg, contextFg, indices, parsed)
}

function inferEmbeddedMarkupLang(lines: readonly string[]): 'typescript' | 'css' | undefined {
  let jsScore = 0
  let cssScore = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    // 出现行首 HTML/XML 标签、注释或 DOCTYPE，说明本 hunk 本身就是标签结构，交给 html/xml 正常解析
    if (/^(?:<\/?[a-zA-Z][\w:-]*(?:\s|>|\/|$)|<!--|<!DOCTYPE\b)/i.test(trimmed)) {
      return undefined
    }
    if (
      /^(?:\/\/|\/\*|\*\/|(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|import|return|if|else|for|while|switch|try|catch|throw|await)\b)/.test(trimmed)
      || /(?:=>|===|!==|\b(?:document|window|console)\.)/.test(trimmed)
    ) {
      jsScore++
    }
    else if (
      /^(?:@(?:media|keyframes|import|layer|supports|font-face)\b|[.#:\[][^{}]*\{|--[\w-]+\s*:|[a-z-]+\s*:\s*[^;]+;\s*$)/i.test(trimmed)
    ) {
      cssScore++
    }
  }

  if (jsScore > 0 && jsScore >= cssScore) return 'typescript'
  if (cssScore > 0) return 'css'
  return undefined
}

function highlightWithHljs(
  lines: readonly string[],
  lang: string,
  theme: Theme,
  plainFg: SyntaxConfig['plainFg'],
  contextFg?: SyntaxConfig['contextFg'],
  indices?: readonly number[],
  parsed?: readonly ParsedDiffLine[],
): string[] {
  const fallback = () =>
    lines.map((line, k) => {
      const isContext = contextFg && indices && parsed && parsed[indices[k]!]?.kind === 'context'
      return theme.fg(isContext ? contextFg : plainFg, line)
    })

  try {
    const highlighted = highlightCode(lines.join('\n'), lang)
    if (highlighted.length !== lines.length) return fallback()

    // 若 highlightCode 因未注册语言或内部异常回退为全量 mdCodeBlock 色，则统一降级为普通前景，
    // 避免把未高亮代码染成 mdCodeBlock（如 dark 主题下的全绿）
    const getFgAnsi = (theme as Partial<Theme>).getFgAnsi
    if (typeof getFgAnsi === 'function') {
      const mdAnsi = getFgAnsi.call(theme, 'mdCodeBlock')
      const textAnsi = getFgAnsi.call(theme, 'text')
      if (mdAnsi !== textAnsi) {
        let sawNonEmpty = false
        let allMdFallback = true
        for (let k = 0; k < lines.length; k++) {
          if (lines[k]!.length === 0) continue
          sawNonEmpty = true
          if (highlighted[k] !== theme.fg('mdCodeBlock', lines[k]!)) {
            allMdFallback = false
            break
          }
        }
        if (sawNonEmpty && allMdFallback) return fallback()
      }
    }

    return highlighted.map((out, k) => {
      if (stripTerminalSequences(out) === lines[k]) return out
      const isContext = contextFg && indices && parsed && parsed[indices[k]!]?.kind === 'context'
      return theme.fg(isContext ? contextFg : plainFg, lines[k]!)
    })
  }
  catch {
    return fallback()
  }
}

function highlightMarkdownHunk(
  lines: readonly string[],
  theme: Theme,
  syntax: SyntaxConfig,
  contextFg?: SyntaxConfig['contextFg'],
  indices?: readonly number[],
  parsed?: readonly ParsedDiffLine[],
): string[] {
  const plainFg = syntax.plainFg
  const out = new Array<string>(lines.length)
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const fenceOpen = /^(\s*)(`{3,}|~{3,})([^\r\n]*)$/.exec(line)
    if (fenceOpen) {
      const lead = fenceOpen[1]!
      const marker = fenceOpen[2]!
      const info = fenceOpen[3]!
      const fenceChar = marker[0]!
      const fenceLen = marker.length
      const rawLang = info.trim().split(/\s+/)[0]?.toLowerCase()
      const fenceLang = rawLang ? (resolveLanguage(`f.${rawLang}`, syntax) ?? rawLang) : undefined
      out[i] = `${lead}${theme.fg('mdCodeBlockBorder', marker)}${info ? theme.fg('mdCode', info) : ''}`
      i++

      const codeStart = i
      const codeLines: string[] = []
      while (i < lines.length) {
        const cur = lines[i]!
        const closeMatch = /^(\s*)(`{3,}|~{3,})\s*$/.exec(cur)
        if (closeMatch && closeMatch[2]![0] === fenceChar && closeMatch[2]!.length >= fenceLen) {
          break
        }
        codeLines.push(cur)
        i++
      }

      if (codeLines.length > 0) {
        const innerHighlighted = fenceLang && fenceLang !== 'markdown'
          ? highlightWithHljs(codeLines, fenceLang, theme, 'mdCode')
          : codeLines.map((cl) => theme.fg('mdCode', cl))
        for (let k = 0; k < codeLines.length; k++) {
          out[codeStart + k] = innerHighlighted[k]!
        }
      }

      if (i < lines.length) {
        out[i] = theme.fg('mdCodeBlockBorder', lines[i]!)
        i++
      }
      continue
    }

    const isContext = Boolean(contextFg && indices && parsed && parsed[indices[i]!]?.kind === 'context')
    const baseColor: ThemeColor = isContext ? contextFg! : plainFg
    out[i] = highlightMarkdownLine(line, theme, baseColor)
    i++
  }

  return out
}

function highlightMarkdownLine(line: string, theme: Theme, baseColor: ThemeColor): string {
  if (!line) return ''

  // ATX 标题：# Heading
  const headingMatch = /^( {0,3})(#{1,6})((?:\s+.*)?)$/.exec(line)
  if (headingMatch) {
    const [, lead, hashes, rest] = headingMatch
    const styledRest = rest ? boldIfSupported(theme, theme.fg('mdHeading', rest)) : ''
    return `${lead}${theme.fg('mdHeading', hashes!)}${styledRest}`
  }

  // 分割线：--- / *** / ___
  if (/^ {0,3}(?:([-*_])\s*){3,}$/.test(line)) {
    return theme.fg('mdHr', line)
  }

  // 引用块：> quote
  const quoteMatch = /^( {0,3}(?:>\s?)+)(.*)$/.exec(line)
  if (quoteMatch) {
    const [, prefix, rest] = quoteMatch
    return `${theme.fg('mdQuoteBorder', prefix!)}${highlightMarkdownInline(rest!, theme, 'mdQuote')}`
  }

  // 无序/有序列表（含任务复选框）
  const listMatch = /^( *)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?(.*)$/.exec(line)
  if (listMatch) {
    const [, lead, marker, space, checkbox, rest] = listMatch
    const boxStyled = checkbox ? theme.fg('accent', checkbox) : ''
    return `${lead}${theme.fg('mdListBullet', marker!)}${space}${boxStyled}${highlightMarkdownInline(rest!, theme, baseColor)}`
  }

  return highlightMarkdownInline(line, theme, baseColor)
}

function highlightMarkdownInline(text: string, theme: Theme, baseColor: ThemeColor): string {
  if (!text) return ''
  let out = ''
  let i = 0
  let plainStart = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out += theme.fg(baseColor, text.slice(plainStart, end))
    }
  }

  while (i < text.length) {
    const ch = text[i]!

    // 行内代码：`code`
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++
      const close = text.indexOf('`'.repeat(ticks), i + ticks)
      if (close !== -1) {
        flushPlain(i)
        const end = close + ticks
        out += theme.fg('mdCode', text.slice(i, end))
        i = end
        plainStart = end
        continue
      }
    }

    // 链接 / 图片：[label](url) 或 ![alt](url)
    if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
      const bangLen = ch === '!' ? 1 : 0
      const closeBracket = text.indexOf(']', i + bangLen + 1)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) {
          flushPlain(i)
          const prefix = text.slice(i, i + bangLen + 1)
          const label = text.slice(i + bangLen + 1, closeBracket)
          const urlPart = text.slice(closeBracket + 1, closeParen + 1)
          out += theme.fg('syntaxPunctuation', prefix)
          out += theme.fg('mdLink', label)
          out += theme.fg('syntaxPunctuation', ']')
          out += theme.fg('mdLinkUrl', urlPart)
          i = closeParen + 1
          plainStart = i
          continue
        }
      }
    }

    // 粗体：**text**
    if (ch === '*' && text[i + 1] === '*') {
      const close = text.indexOf('**', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        const end = close + 2
        out += boldIfSupported(theme, theme.fg('warning', text.slice(i, end)))
        i = end
        plainStart = end
        continue
      }
    }

    // 斜体：*text*（不与 ** 混淆）
    if (ch === '*' && text[i + 1] !== '*' && text[i + 1] !== ' ') {
      const close = text.indexOf('*', i + 1)
      if (close > i + 1 && text[close - 1] !== ' ') {
        flushPlain(i)
        const end = close + 1
        out += italicIfSupported(theme, theme.fg(baseColor, text.slice(i, end)))
        i = end
        plainStart = end
        continue
      }
    }

    i++
  }

  flushPlain(text.length)
  return out
}

function boldIfSupported(theme: Theme, text: string): string {
  return typeof theme.bold === 'function' ? theme.bold(text) : text
}

function italicIfSupported(theme: Theme, text: string): string {
  return typeof theme.italic === 'function' ? theme.italic(text) : text
}

function computeAllWordRanges(
  parsed: readonly ParsedDiffLine[],
  wordDiff: WordDiffConfig,
  tabWidth: number,
): Map<number, TextRange[]> {
  const map = new Map<number, TextRange[]>()
  if (!wordDiff.enabled || wordDiff.pairing === 'none') return map

  let i = 0
  while (i < parsed.length) {
    if (parsed[i]!.kind !== 'removed') {
      i++
      continue
    }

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

    // 仅当相邻删除块与新增块行数相等时逐行配对做词级对比，避免错位配对
    if (removedIndices.length > 0 && removedIndices.length === addedIndices.length) {
      for (let k = 0; k < removedIndices.length; k++) {
        const oldIdx = removedIndices[k]!
        const newIdx = addedIndices[k]!
        const oldLine = parsed[oldIdx] as CodeDiffLine
        const newLine = parsed[newIdx] as CodeDiffLine
        // 在未展开 Tab 的原文上做词级对比，再映射到展开后的显示偏移，保证 Tab 与空格互换可被高亮
        const { oldRanges, newRanges } = computeWordDiffRanges(oldLine.rawContent, newLine.rawContent, wordDiff)
        const mappedOld = mapRawRangesToDisplay(oldLine.rawContent, oldRanges, tabWidth)
        const mappedNew = mapRawRangesToDisplay(newLine.rawContent, newRanges, tabWidth)
        if (mappedOld.length > 0) map.set(oldIdx, mappedOld)
        if (mappedNew.length > 0) map.set(newIdx, mappedNew)
      }
    }
  }
  return map
}

/** 按 grapheme 切分并合并连续 ASCII 词/空白，绝不拆开代理对、Emoji 或组合字符 */
function tokenizeGraphemeSafe(text: string, baseOffset: number): TokenSpan[] {
  const tokens: TokenSpan[] = []
  let bufText = ''
  let bufStart = 0
  let bufKind: 'word' | 'space' | null = null

  const flush = () => {
    if (!bufKind) return
    tokens.push({ text: bufText, start: baseOffset + bufStart, end: baseOffset + bufStart + bufText.length })
    bufText = ''
    bufKind = null
  }

  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    if (segment.length === 1 && ASCII_WORD_RE.test(segment)) {
      if (bufKind === 'word') {
        bufText += segment
      }
      else {
        flush()
        bufKind = 'word'
        bufStart = index
        bufText = segment
      }
    }
    else if (segment === ' ' || segment === '\t') {
      if (bufKind === 'space') {
        bufText += segment
      }
      else {
        flush()
        bufKind = 'space'
        bufStart = index
        bufText = segment
      }
    }
    else {
      flush()
      tokens.push({ text: segment, start: baseOffset + index, end: baseOffset + index + segment.length })
    }
  }
  flush()
  return tokens
}

function lcsDiff(oldTokens: readonly TokenSpan[], newTokens: readonly TokenSpan[]): LcsResult {
  const m = oldTokens.length
  const n = newTokens.length
  const stride = n + 1
  const dp = new Uint16Array((m + 1) * stride)

  for (let i = m - 1; i >= 0; i--) {
    const oldText = oldTokens[i]!.text
    const row = i * stride
    const nextRow = (i + 1) * stride
    for (let j = n - 1; j >= 0; j--) {
      if (oldText === newTokens[j]!.text) {
        dp[row + j] = dp[nextRow + j + 1]! + 1
      }
      else {
        const down = dp[nextRow + j]!
        const right = dp[row + j + 1]!
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  const oldChanged: TextRange[] = []
  const newChanged: TextRange[] = []
  let matchedNonWsChars = 0
  let i = 0
  let j = 0

  while (i < m && j < n) {
    if (oldTokens[i]!.text === newTokens[j]!.text) {
      matchedNonWsChars += nonWsLength(oldTokens[i]!.text)
      i++
      j++
    }
    else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      oldChanged.push({ start: oldTokens[i]!.start, end: oldTokens[i]!.end })
      i++
    }
    else {
      newChanged.push({ start: newTokens[j]!.start, end: newTokens[j]!.end })
      j++
    }
  }

  while (i < m) {
    oldChanged.push({ start: oldTokens[i]!.start, end: oldTokens[i]!.end })
    i++
  }
  while (j < n) {
    newChanged.push({ start: newTokens[j]!.start, end: newTokens[j]!.end })
    j++
  }

  return { oldChanged, newChanged, matchedNonWsChars }
}

function mergeRanges(ranges: readonly TextRange[]): TextRange[] {
  if (ranges.length <= 1) return [...ranges]
  const merged: TextRange[] = [{ ...ranges[0]! }]
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]!
    const cur = ranges[i]!
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end)
    }
    else {
      merged.push({ ...cur })
    }
  }
  return merged
}

function nonWsLength(text: string): number {
  return text.replace(/\s+/g, '').length
}

function updateSgrState(state: SgrState, paramsRaw: string): void {
  const parts = paramsRaw === '' ? [0] : paramsRaw.split(';').map((p) => (p === '' ? 0 : Number.parseInt(p, 10)))
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i]!
    if (code === 0) {
      state.fg = undefined
      state.bg = undefined
      state.bold = false
      state.dim = false
      state.italic = false
      state.underline = false
      state.inverse = false
      state.strikethrough = false
    }
    else if (code === 1) state.bold = true
    else if (code === 2) state.dim = true
    else if (code === 3) state.italic = true
    else if (code === 4) state.underline = true
    else if (code === 7) state.inverse = true
    else if (code === 9) state.strikethrough = true
    else if (code === 22) {
      state.bold = false
      state.dim = false
    }
    else if (code === 23) state.italic = false
    else if (code === 24) state.underline = false
    else if (code === 27) state.inverse = false
    else if (code === 29) state.strikethrough = false
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) state.fg = `\x1b[${code}m`
    else if (code === 39) state.fg = undefined
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) state.bg = `\x1b[${code}m`
    else if (code === 49) state.bg = undefined
    else if (code === 38 || code === 48) {
      const mode = parts[i + 1]
      if (mode === 5 && i + 2 < parts.length) {
        const seq = `\x1b[${code};5;${parts[i + 2]}m`
        if (code === 38) state.fg = seq
        else state.bg = seq
        i += 2
      }
      else if (mode === 2 && i + 4 < parts.length) {
        const seq = `\x1b[${code};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}m`
        if (code === 38) state.fg = seq
        else state.bg = seq
        i += 4
      }
    }
  }
}

function closeSgrState(state: SgrState): string {
  let out = ''
  if (state.underline) out += '\x1b[24m'
  if (state.italic) out += '\x1b[23m'
  if (state.inverse) out += '\x1b[27m'
  if (state.strikethrough) out += '\x1b[29m'
  if (state.bold || state.dim) out += '\x1b[22m'
  if (state.fg) out += '\x1b[39m'
  return out
}

function openSgrState(state: SgrState): string {
  let out = ''
  if (state.bg) out += state.bg
  if (state.fg) out += state.fg
  if (state.bold) out += '\x1b[1m'
  if (state.dim) out += '\x1b[2m'
  if (state.italic) out += '\x1b[3m'
  if (state.underline) out += '\x1b[4m'
  if (state.inverse) out += '\x1b[7m'
  if (state.strikethrough) out += '\x1b[9m'
  return out
}

export interface TextRange {
  start: number
  end: number
}

export interface WordDiffRanges {
  oldRanges: TextRange[]
  newRanges: TextRange[]
}

export interface DiffPalette {
  addedLineBg: string
  addedWordBg: string
  removedLineBg: string
  removedWordBg: string
}

export interface RenderHighlightedDiffOptions {
  config?: DiffHighlightConfig
  palette?: DiffPalette
  /** 为 true 时行尾不发闭合背景，交给外层 createFullBleedBoxBgFn 铺满全宽后统一 \x1b[49m */
  fullBleed?: boolean
  /** fullBleed 为 false 时行尾恢复的外层背景 ANSI，默认 \x1b[49m */
  outerBgRestore?: string
}

type CodeDiffLine = {
  kind: 'added' | 'removed' | 'context'
  lineNum: string
  rawContent: string
  content: string
}

type RawDiffLine = {
  kind: 'raw'
  raw: string
}

export type ParsedDiffLine = CodeDiffLine | RawDiffLine

type TokenSpan = {
  text: string
  start: number
  end: number
}

type LcsResult = {
  oldChanged: TextRange[]
  newChanged: TextRange[]
  matchedNonWsChars: number
}

type SgrState = {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
  strikethrough?: boolean
}
