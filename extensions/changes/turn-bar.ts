/**
 * 每轮对话底部的改动折叠条组件（通过 registerEntryRenderer 原位渲染）
 *
 * 三层原地交互（复用 lib/fold-bar 视觉规范与 tool-group / acp 一致）：
 * - 第 1 层（默认折叠）：1 行带背景摘要条（单文件直显文件名与增删数，多文件显示文件数、增删汇总与文件预览）
 * - 第 2 层（多文件展开）：每文件 1 行紧凑清单（vv-icons 文件图标 + A/M/D 状态徽章 + +N -M 统计）
 * - 第 3 层（单文件一步展开 / 多文件点击某行展开）：宽度自适应双栏/单栏语法高亮 diff（超长支持鼠标滚轮滚动）
 */
import type { Theme } from '@earendil-works/pi-coding-agent'
import { type Component, truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from '@earendil-works/pi-tui'
import { basename } from 'node:path'
import {
  type BgSpec,
  foldChevron,
  foldHeaderRail,
  foldListRail,
  paintFullWidthBar,
  paintPaddedFoldBar,
  resolveBgAnsi,
} from '../../lib/fold-bar'
import { paintToolIcon, toolIcon, uiIcon } from '../../lib/tool-icons'
import { loadConfig as loadDiffHighlightConfig, type DiffHighlightConfig } from '../diff-highlight/config'
import { getHighlightGrammarSig, resolveContainerBgAnsi, resolveDiffPalette } from '../diff-highlight/render'
import { renderAdaptiveDiffLines } from '../diff-highlight/split'
import type { ChangesConfig } from './config'
import type { TurnArchivePayload, TurnChangesEntryData, TurnFileStatus, TurnFileSummary } from './store'
import { isArr, isFn } from '../../lib/is'

/** 写入会话时间线的轻量自定义条目类型（不进 LLM 上下文） */
export const CHANGES_TURN_ENTRY = 'pi-changes-turn-v1'

const HEADER_BG: BgSpec = { kind: 'token', token: 'selectedBg' }
const DRAWER_FALLBACK_BG: BgSpec = { kind: 'token', token: 'toolPendingBg' }

/** 记录最近一次交互过的折叠条（sessionId:turnId），帮助多轮对话收起后快速找回刚才看过的位置 */
let lastInteractedTurnKey: string | undefined

/** 构造单轮底部改动折叠条组件（惰性读取磁盘归档，折叠态零磁盘 IO） */
export function renderTurnChangesBar(
  data: TurnChangesEntryData | undefined,
  expanded: boolean,
  theme: Theme,
  options: TurnBarOptions,
): Component | undefined {
  if (!data || !isArr(data.files) || data.files.length === 0) return undefined
  return new TurnChangesBarComponent(data, expanded, theme, options)
}

class TurnChangesBarComponent implements Component {
  private expanded: boolean
  private wasOpened: boolean
  private lastActiveFilePath?: string
  private readonly visitedFiles = new Set<string>()
  private readonly expandedFiles = new Set<string>()
  private readonly fileScrollOffsets = new Map<string, number>()
  private readonly diffCache = new Map<string, { width: number; grammarSig: string; layout: 'split' | 'unified'; lines: string[] }>()
  private archiveLoaded = false
  private archive?: TurnArchivePayload
  private regions: TurnBarHitRegion[] = []
  private readonly diffConfig: DiffHighlightConfig
  private readonly turnKey: string

  constructor(
    private readonly data: TurnChangesEntryData,
    initialExpanded: boolean,
    private readonly theme: Theme,
    private readonly options: TurnBarOptions,
  ) {
    this.expanded = initialExpanded
    this.wasOpened = initialExpanded
    this.turnKey = `${data.sessionId}:${data.turnId}`
    if (initialExpanded && data.files.length === 1) {
      const only = data.files[0]!
      this.lastActiveFilePath = only.path
      this.visitedFiles.add(only.path)
    }
    this.diffConfig = loadDiffHighlightConfig(undefined, {
      cwd: data.cwd,
      projectTrusted: options.projectTrusted,
    })
  }

  render(width: number): readonly string[] {
    if (width <= 0) return []
    const { config, theme } = this.context()
    const files = this.data.files
    const singleFile = files.length === 1
    const lines: string[] = []
    const regions: TurnBarHitRegion[] = []

    // 第 1 层：全宽带背景汇总标题条
    const headerStartY = lines.length
    const headerLines = this.renderHeader(width, singleFile)
    for (const line of headerLines) lines.push(line)
    regions.push({ kind: 'header', startY: headerStartY, endY: lines.length })

    if (!this.expanded) {
      this.regions = regions
      return lines
    }

    // 单文件点击标题条一步直接展开第 3 层自适应 diff
    if (singleFile) {
      const only = files[0]!
      this.appendFileDiffBlock(only, width, lines, regions, { topPad: config.paddingY === 0 })
      this.regions = regions
      return lines
    }

    // 多文件第 2 层：紧凑文件清单 + 已点开文件的第 3 层原地 diff（展开态在文件间加入留白与细分割线）
    let prevFileOpen = false
    for (let index = 0; index < files.length; index++) {
      const file = files[index]!
      const fileOpen = this.expandedFiles.has(file.path)
      if (index > 0 && (prevFileOpen || fileOpen)) {
        lines.push(this.renderFileDivider(width))
      }

      const rowY = lines.length
      lines.push(this.renderMemberRow(file, fileOpen, width))
      regions.push({ kind: 'file-row', startY: rowY, endY: rowY + 1, filePath: file.path })

      if (fileOpen) {
        this.appendFileDiffBlock(file, width, lines, regions, { topPad: true })
      }
      prevFileOpen = fileOpen
    }

    if (!prevFileOpen && config.paddingY > 0) {
      const drawerBg = this.resolveDrawerBgAnsi()
      const padLine = paintFullWidthBar(foldListRail(theme), width, drawerBg)
      for (let i = 0; i < config.paddingY; i++) lines.push(padLine)
    }

    this.regions = regions
    return lines
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const region = this.regions.find((item) => event.y >= item.startY && event.y < item.endY)
    if (!region) return undefined

    // 滚轮滚动超长 diff 视口；到顶/底后交还给外层对话滚动
    if (event.type === 'wheel' && region.kind === 'diff-viewport' && region.maxOffset > 0) {
      const current = this.fileScrollOffsets.get(region.filePath) ?? 0
      const step = (event.wheelDelta ?? 0) * 3
      const next = Math.max(0, Math.min(region.maxOffset, current + step))
      if (next === current) return undefined
      this.fileScrollOffsets.set(region.filePath, next)
      return { handled: true, render: true }
    }

    // 仅拦截左键单击，保留 press 与拖拽选字
    if (event.type !== 'click' || event.button !== 'left') return undefined

    if (region.kind === 'header') {
      this.expanded = !this.expanded
      this.wasOpened = true
      lastInteractedTurnKey = this.turnKey
      if (this.data.files.length === 1) {
        const only = this.data.files[0]!
        this.lastActiveFilePath = only.path
        this.visitedFiles.add(only.path)
      }
      if (!this.expanded) {
        this.expandedFiles.clear()
      }
      return { handled: true, render: true }
    }

    if (region.kind === 'file-row') {
      this.wasOpened = true
      this.lastActiveFilePath = region.filePath
      this.visitedFiles.add(region.filePath)
      lastInteractedTurnKey = this.turnKey
      if (this.expandedFiles.has(region.filePath)) {
        this.expandedFiles.delete(region.filePath)
      }
      else {
        this.expandedFiles.add(region.filePath)
      }
      return { handled: true, render: true }
    }

    // 仅点击行号左侧竖轨区（│  ）时收起当前代码块，正文与行号区完整留给拖拽/双击选字复制
    if (region.kind === 'diff-viewport' && event.x >= 0 && event.x < region.railWidth) {
      this.wasOpened = true
      this.lastActiveFilePath = region.filePath
      this.visitedFiles.add(region.filePath)
      lastInteractedTurnKey = this.turnKey
      if (this.data.files.length === 1) {
        this.expanded = false
      }
      else {
        this.expandedFiles.delete(region.filePath)
      }
      return { handled: true, render: true }
    }

    return undefined
  }

  invalidate(): void {
    this.diffCache.clear()
  }

  private context() {
    return { config: this.options.config, theme: this.theme }
  }

  private ensureArchiveLoaded(): TurnArchivePayload | undefined {
    if (!this.archiveLoaded) {
      this.archiveLoaded = true
      this.archive = this.options.loadTurnArchive(this.data.sessionId, this.data.turnId)
    }
    return this.archive
  }

  private renderHeader(width: number, singleFile: boolean): string[] {
    const { config, theme } = this.context()
    const files = this.data.files
    const bgAnsi = resolveBgAnsi(theme, HEADER_BG)
    const isLastOpened = this.wasOpened && lastInteractedTurnKey === this.turnKey
    const railColor = isLastOpened
      ? 'warning'
      : files.every((f) => f.status === 'added')
      ? 'success'
      : files.some((f) => f.status === 'deleted')
      ? 'warning'
      : 'accent'
    const rail = foldHeaderRail(railColor, theme)
    const arrow = foldChevron(this.expanded, config.showIcons, theme)
    const innerWidth = Math.max(1, width - 1)
    // 使用 warning 暖色作为「上次打开位置」锚点（pretty-cat 中 accent 与 toolTitle 同为 blue，需冷暖反差才醒目）
    const titleColor = isLastOpened ? 'warning' : 'toolTitle'
    const visitedMark = isLastOpened
      ? ` ${theme.fg('warning', '●')}`
      : this.wasOpened
      ? ` ${theme.fg('dim', '✓')}`
      : ''

    if (singleFile) {
      const file = files[0]!
      const badge = formatStatusBadge(file.status, theme)
      const icon = config.showIcons ? renderFileIcon(file.path, theme) : ''
      const iconPart = icon ? `${icon} ` : ''
      const stats = formatChangeStats(file.added, file.removed, file.note, theme)
      const right = `${stats ? `${theme.fg('dim', ' · ')}${stats}` : ''}${visitedMark}`
      const lead = `${rail} ${arrow} ${badge} ${iconPart}${theme.fg(titleColor, boldText(theme, file.displayPath))}`
      const content = fitWithTrailing(lead, right, innerWidth)
      return paintPaddedFoldBar(content, width, bgAnsi, {
        rail,
        paddingTop: config.paddingY,
        paddingBottom: config.paddingY,
      })
    }

    const totalAdded = files.reduce((sum, f) => sum + f.added, 0)
    const totalRemoved = files.reduce((sum, f) => sum + f.removed, 0)
    const editIcon = config.showIcons ? `${paintToolIcon(theme, uiIcon('rename') ?? toolIcon('edit')!)} ` : ''
    const title = theme.fg(titleColor, boldText(theme, `${files.length} files changed`))
    const stats = formatChangeStats(totalAdded, totalRemoved, undefined, theme)
    const statsPart = stats ? `${theme.fg('dim', ' · ')}${stats}` : ''
    const lead = `${rail} ${arrow} ${editIcon}${title}${statsPart}${visitedMark}`

    // 宽屏下附带最多 3 个文件名速览，窄屏自动省略
    const previewNames = files.slice(0, 3).map((f) => basename(f.displayPath))
    const extra = files.length > 3 ? ` +${files.length - 3}` : ''
    const preview = `${theme.fg('dim', ' · ')}${theme.fg('muted', `${previewNames.join(', ')}${extra}`)}`

    const full = `${lead}${preview}`
    const content = visibleWidth(full) <= innerWidth ? full : truncateToWidth(lead, innerWidth)
    return paintPaddedFoldBar(content, width, bgAnsi, {
      rail,
      paddingTop: config.paddingY,
      paddingBottom: config.paddingY,
    })
  }

  private resolveDrawerBgAnsi(): string | null {
    const resolved = resolveContainerBgAnsi(this.theme, this.diffConfig.cardBg)
    return resolved === undefined ? resolveBgAnsi(this.theme, DRAWER_FALLBACK_BG) : resolved
  }

  private renderFileDivider(width: number): string {
    const { theme } = this.context()
    const rail = foldListRail(theme)
    const ruleWidth = Math.max(1, width - 3)
    const content = `${rail} ${theme.fg('borderMuted', '─'.repeat(ruleWidth))}`
    return paintFullWidthBar(content, width, this.resolveDrawerBgAnsi())
  }

  private renderMemberRow(file: TurnFileSummary, fileOpen: boolean, width: number): string {
    const { config, theme } = this.context()
    const isLastActive = this.lastActiveFilePath === file.path
    const isVisited = this.visitedFiles.has(file.path)
    // 刚收起的文件抬亮底色（selectedBg）+ 暖色粗轨 ┃ 与文件名，一眼锁回原位；展开态保持抽屉同底无断层
    const bgAnsi = isLastActive && !fileOpen ? resolveBgAnsi(theme, HEADER_BG) : this.resolveDrawerBgAnsi()
    const rail = isLastActive ? theme.fg('warning', '┃') : foldListRail(theme)
    const arrow = foldChevron(fileOpen, config.showIcons, theme)
    const badge = formatStatusBadge(file.status, theme)
    const icon = config.showIcons ? renderFileIcon(file.path, theme) : ''
    const iconPart = icon ? `${icon} ` : ''
    const nameColor = isLastActive ? 'warning' : isVisited ? 'muted' : 'toolTitle'
    const name = theme.fg(nameColor, fileOpen || isLastActive ? boldText(theme, file.displayPath) : file.displayPath)
    const stats = formatChangeStats(file.added, file.removed, file.note, theme)
    const mark = isLastActive
      ? theme.fg('warning', '●')
      : isVisited
      ? theme.fg('dim', '✓')
      : ''
    const right = mark ? (stats ? `${mark} ${stats}` : mark) : stats

    const left = `${rail}  ${arrow} ${badge} ${iconPart}${name}`
    const maxW = Math.max(1, width - 1)
    if (!right) return paintFullWidthBar(truncateToWidth(left, maxW), width, bgAnsi)

    const rightW = visibleWidth(right)
    const availLeft = maxW - rightW - 2
    if (availLeft <= 8) return paintFullWidthBar(truncateToWidth(left, maxW), width, bgAnsi)

    const trimmedLeft = visibleWidth(left) > availLeft ? truncateToWidth(left, availLeft) : left
    const gap = Math.max(2, maxW - visibleWidth(trimmedLeft) - rightW)
    return paintFullWidthBar(`${trimmedLeft}${' '.repeat(gap)}${right}`, width, bgAnsi)
  }

  private appendFileDiffBlock(
    file: TurnFileSummary,
    width: number,
    lines: string[],
    regions: TurnBarHitRegion[],
    options: { topPad: boolean },
  ): void {
    const { config, theme } = this.context()
    const diffBgAnsi = this.resolveDrawerBgAnsi()
    const rail = foldListRail(theme)
    const padLine = paintFullWidthBar(rail, width, diffBgAnsi)
    const prefix = `${rail}  `
    const prefixWidth = visibleWidth(prefix)
    const innerWidth = Math.max(1, width - prefixWidth)

    const archive = this.ensureArchiveLoaded()
    const record = archive?.files[file.path]

    if (!archive) {
      const startY = lines.length
      if (options.topPad) lines.push(padLine)
      const msg = `${prefix}${theme.fg('dim', 'Cached diff expired (pruned by LRU/TTL)')}`
      lines.push(paintFullWidthBar(msg, width, diffBgAnsi))
      lines.push(padLine)
      regions.push({
        kind: 'diff-viewport',
        startY,
        endY: lines.length,
        filePath: file.path,
        maxOffset: 0,
        railWidth: prefixWidth,
      })
      return
    }

    if (!record?.diffText) {
      const startY = lines.length
      if (options.topPad) lines.push(padLine)
      const note = record?.note ?? file.note ?? 'No textual diff available'
      const msg = `${prefix}${theme.fg('dim', note)}`
      lines.push(paintFullWidthBar(msg, width, diffBgAnsi))
      lines.push(padLine)
      regions.push({
        kind: 'diff-viewport',
        startY,
        endY: lines.length,
        filePath: file.path,
        maxOffset: 0,
        railWidth: prefixWidth,
      })
      return
    }

    const grammarSig = getHighlightGrammarSig()
    let cached = this.diffCache.get(file.path)
    if (!cached || cached.width !== innerWidth || cached.grammarSig !== grammarSig) {
      const palette = resolveDiffPalette(theme, this.diffConfig)
      const rendered = renderAdaptiveDiffLines(record.diffText, file.path, theme, innerWidth, {
        layout: config.diffLayout,
        splitMinWidth: config.splitMinWidth,
        diffConfig: this.diffConfig,
        palette,
        outerBgRestore: diffBgAnsi ?? '\x1b[49m',
      })
      cached = { width: innerWidth, grammarSig, layout: rendered.layout, lines: rendered.lines }
      this.diffCache.set(file.path, cached)
    }

    const total = cached.lines.length
    const scrollable = this.options.scrollable ? this.options.scrollable() : true
    const maxRows = scrollable ? config.maxInlineDiffRows : Infinity
    const maxOffset = Number.isFinite(maxRows) ? Math.max(0, total - maxRows) : 0
    const offset = Math.max(0, Math.min(this.fileScrollOffsets.get(file.path) ?? 0, maxOffset))
    this.fileScrollOffsets.set(file.path, offset)

    const visibleSlice = maxOffset > 0 ? cached.lines.slice(offset, offset + maxRows) : cached.lines
    const startY = lines.length

    if (options.topPad) lines.push(padLine)

    for (const row of visibleSlice) {
      const combined = `${diffBgAnsi ?? ''}${prefix}${row}`
      const pad = Math.max(0, width - visibleWidth(combined))
      lines.push(`${combined}${diffBgAnsi ?? ''}${' '.repeat(pad)}\x1b[49m`)
    }

    if (maxOffset > 0) {
      const layoutTag = cached.layout === 'split' ? 'split' : 'unified'
      const footerText = `${prefix}${theme.fg('muted', `${offset + 1}–${offset + visibleSlice.length}/${total} · ${layoutTag} · scroll for more`)}`
      lines.push(paintFullWidthBar(truncateToWidth(footerText, width), width, diffBgAnsi))
    }
    else {
      lines.push(padLine)
    }

    regions.push({
      kind: 'diff-viewport',
      startY,
      endY: lines.length,
      filePath: file.path,
      maxOffset,
      railWidth: prefixWidth,
    })
  }
}

function fitWithTrailing(lead: string, trailing: string, maxWidth: number): string {
  if (!trailing) return truncateToWidth(lead, maxWidth)
  const full = `${lead}${trailing}`
  if (visibleWidth(full) <= maxWidth) return full
  const avail = maxWidth - visibleWidth(trailing)
  if (avail <= 6) return truncateToWidth(lead, maxWidth)
  return `${truncateToWidth(lead, avail)}${trailing}`
}

function formatStatusBadge(status: TurnFileStatus, theme: Theme): string {
  if (status === 'added') return theme.fg('success', boldText(theme, 'A'))
  if (status === 'deleted') return theme.fg('error', boldText(theme, 'D'))
  if (status === 'renamed') return theme.fg('accent', boldText(theme, 'R'))
  return theme.fg('warning', boldText(theme, 'M'))
}

function formatChangeStats(added: number, removed: number, note: string | undefined, theme: Theme): string {
  const parts: string[] = []
  if (added > 0) parts.push(theme.fg('toolDiffAdded', `+${added}`))
  if (removed > 0) parts.push(theme.fg('toolDiffRemoved', `-${removed}`))
  if (parts.length > 0) return parts.join(' ')
  return note ? theme.fg('dim', note.split(' — ')[0]!) : ''
}

function renderFileIcon(filePath: string, theme: Theme): string {
  const icon = toolIcon('edit', filePath) ?? toolIcon('tool')
  return icon ? paintToolIcon(theme, icon) : ''
}

function boldText(theme: Theme, text: string): string {
  return isFn(theme.bold) ? theme.bold(text) : text
}

export interface TurnBarOptions {
  config: ChangesConfig
  projectTrusted?: boolean
  scrollable?: () => boolean
  loadTurnArchive: (sessionId: string, turnId: string) => TurnArchivePayload | undefined
}

type TurnBarHitRegion =
  | { kind: 'header'; startY: number; endY: number }
  | { kind: 'file-row'; startY: number; endY: number; filePath: string }
  | { kind: 'diff-viewport'; startY: number; endY: number; filePath: string; maxOffset: number; railWidth: number }
