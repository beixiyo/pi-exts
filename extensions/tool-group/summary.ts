/**
 * 分组汇总行、清单行、思考折叠行与失败简报行格式化
 *
 * 复用 lib/fold-bar 的全宽铺底与导轨样式，以及 lib/tool-icons（vv-icons.nvim 数据源）；
 * 所有渲染结果均按可用宽度安全裁剪（visibleWidth <= width）
 */
import { homedir } from 'node:os'
import { relative } from 'node:path'
import type { EditToolDetails, Theme } from '@earendil-works/pi-coding-agent'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import {
  foldChevron,
  foldHeaderAccent,
  foldHeaderRail,
  foldListRail,
  foldStatusGlyph,
  paintFullWidthBar,
  paintPaddedFoldBar,
  resolveBgAnsi,
} from '../../lib/fold-bar'
import {
  commandIconKey,
  diagnosticIcon,
  paintToolIcon,
  type ToolIcon,
  toolCommand,
  toolIcon,
  toolPath,
  uiIcon,
} from '../../lib/tool-icons'
import type { ToolGroupConfig } from './config'
import type { CodemodeNestedCall, ContentBlock, MemberStatus, ToolGroup, ToolGroupMember } from './grouping'

const MAX_TARGET_CHARS = 96
const MAX_ERROR_CHARS = 120

/** 判断该组是否仅为单条纯工具（无吸收思考，点击直接展开原生卡片） */
export function isSingleToolGroup(group: ToolGroup, config: ToolGroupConfig): boolean {
  const effectiveThinking = config.foldThinking ? group.thinkingCount : 0
  return group.totalCount === 1 && effectiveThinking === 0
}

/** 渲染第 1 层 / 第 2 层顶部的全宽带背景汇总标题条（含可配置的上下内边距） */
export function formatGroupHeader(
  group: ToolGroup,
  expanded: boolean,
  theme: Theme,
  config: ToolGroupConfig,
  cwd: string,
  width: number,
  now = Date.now(),
  options: { paddingTop?: number; paddingBottom?: number } = {},
): string[] {
  if (width <= 0) return []

  const status = groupStatus(group)
  const bgAnsi = resolveBgAnsi(theme, group.errorCount > 0 ? config.colors.errorHeaderBg : config.colors.headerBg)
  const paddingTop = options.paddingTop ?? config.paddingY
  const paddingBottom = options.paddingBottom ?? config.paddingY

  // 单条纯工具直接显示具体工具名、目标与指标，不再显示冗余的 "1 call · read×1"
  if (isSingleToolGroup(group, config)) {
    const member = group.members[0]!
    const rail = foldHeaderRail(foldHeaderAccent(status), theme)
    const content = buildMemberLineContent(member, expanded, `${rail} `, theme, config, cwd, width - 1, now)
    return paintPaddedFoldBar(content, width, bgAnsi, { rail, paddingTop, paddingBottom })
  }

  const rail = foldHeaderRail(foldHeaderAccent(status), theme)
  const arrow = foldChevron(expanded, config.showIcons, theme)
  const statusIcon = foldStatusGlyph(status, theme)
  const countText = `${group.totalCount} ${group.totalCount === 1 ? 'call' : 'calls'}`
  const runningBadge = group.runningCount > 0 ? theme.fg('warning', ` (${group.runningCount} running)`) : ''
  const failedBadge = group.errorCount > 0 ? `${sep(theme)}${theme.fg('error', `${group.errorCount} failed`)}` : ''

  const durationMs = group.hasRunning ? liveGroupDuration(group, now) : group.durationMs
  const durationBadge = config.showDuration && durationMs !== undefined
    ? `${sep(theme)}${theme.fg('dim', formatDuration(durationMs))}`
    : ''

  const lead = `${rail} ${arrow} ${statusIcon} ${theme.fg(group.errorCount > 0 ? 'error' : 'toolTitle', theme.bold(countText))}${runningBadge}${failedBadge}`
  const thoughtsBadge = formatThinkingCountBadge(config.foldThinking ? group.thinkingCount : 0, theme, config)
  const breakdown = formatToolBreakdown(group.members, theme, config, true)
  const innerWidth = Math.max(1, width - 1)

  const middleParts = [thoughtsBadge, breakdown].filter(Boolean)
  let line: string
  if (middleParts.length > 0) {
    const full = `${lead}${sep(theme)}${middleParts.join(sep(theme))}${durationBadge}`
    if (visibleWidth(full) <= innerWidth) {
      line = full
    }
    else {
      // 窄屏先去掉 codemode 内部子调用明细，尽量保住思考计数、顶层工具计数和耗时
      const compactBreakdown = formatToolBreakdown(group.members, theme, config, false)
      const compactParts = [thoughtsBadge, compactBreakdown].filter(Boolean)
      const medium = `${lead}${sep(theme)}${compactParts.join(sep(theme))}${durationBadge}`
      if (visibleWidth(medium) <= innerWidth) {
        line = medium
      }
      else {
        const withDurationWidth = innerWidth - visibleWidth(durationBadge)
        if (durationBadge && withDurationWidth > visibleWidth(lead) + 6) {
          line = `${truncateToWidth(`${lead}${sep(theme)}${compactParts.join(sep(theme))}`, withDurationWidth)}${durationBadge}`
        }
        else {
          line = truncateToWidth(`${lead}${durationBadge}`, innerWidth)
        }
      }
    }
  }
  else {
    line = truncateToWidth(`${lead}${durationBadge}`, innerWidth)
  }

  return paintPaddedFoldBar(line, width, bgAnsi, { rail, paddingTop, paddingBottom })
}

/** 渲染第 2 层清单中的单条工具 / codemode 摘要行（带抽屉底色与左导轨） */
export function formatMemberRow(
  member: ToolGroupMember,
  memberExpanded: boolean,
  theme: Theme,
  config: ToolGroupConfig,
  cwd: string,
  width: number,
  now = Date.now(),
): string {
  if (width <= 0) return ''

  const bgAnsi = resolveBgAnsi(theme, config.colors.listBg)
  const prefix = `${foldListRail(theme)}  `
  const content = buildMemberLineContent(member, memberExpanded, prefix, theme, config, cwd, width - 1, now)
  return paintFullWidthBar(content, width, bgAnsi)
}

/** 渲染思考过程的折叠行或展开态顶部收起标题行（独立条带上下内边距，组内抽屉保持单行紧凑） */
export function formatThinkingRow(
  thinking: { text: string; lineCount: number },
  options: {
    expanded: boolean
    streaming?: boolean
    variant: 'standalone' | 'in-group'
    showPreviewWhenExpanded?: boolean
  },
  theme: Theme,
  config: ToolGroupConfig,
  width: number,
): string[] {
  if (width <= 0) return []

  const isInGroup = options.variant === 'in-group'
  const rail = isInGroup
    ? foldListRail(theme)
    : foldHeaderRail(options.streaming ? 'warning' : 'thinkingText', theme)
  const prefix = isInGroup ? `${rail}  ` : `${rail} `
  const bgAnsi = resolveBgAnsi(theme, isInGroup ? config.colors.listBg : config.colors.thinkingBg)

  const arrow = foldChevron(options.expanded, config.showIcons, theme)
  const icon = config.showIcons ? `${paintToolIcon(theme, diagnosticIcon('hint'))} ` : ''
  const status = options.streaming ? `${theme.fg('warning', '◐')} ` : ''
  const label = theme.fg('thinkingText', options.streaming ? 'thinking' : 'thought')
  const count = thinking.lineCount > 1 ? theme.fg('dim', ` (${thinking.lineCount} lines)`) : ''

  const shouldShowPreview = config.showThinkingPreview
    && (!options.expanded || options.showPreviewWhenExpanded === true)
  const preview = shouldShowPreview ? extractThinkingPreview(thinking.text, Boolean(options.streaming)) : ''
  const previewPart = preview ? `${sep(theme)}${theme.italic(theme.fg('thinkingText', preview))}` : ''

  const lead = `${prefix}${arrow} ${status}${icon}${label}`
  const innerWidth = Math.max(1, width - 1)
  const full = `${lead}${previewPart}${count}`

  let line: string
  if (visibleWidth(full) <= innerWidth) {
    line = full
  }
  else if (count && previewPart && innerWidth - visibleWidth(count) > visibleWidth(lead) + 4) {
    line = `${truncateToWidth(`${lead}${previewPart}`, innerWidth - visibleWidth(count))}${count}`
  }
  else {
    line = truncateToWidth(`${lead}${count}`, innerWidth)
  }

  if (isInGroup) return [paintFullWidthBar(line, width, bgAnsi)]
  return paintPaddedFoldBar(line, width, bgAnsi, {
    rail,
    paddingTop: config.paddingY,
    paddingBottom: config.paddingY,
  })
}

/** 渲染展开清单或错误摘要底部的留白补齐行 */
export function formatDrawerBottomPad(
  kind: 'list' | 'error',
  theme: Theme,
  config: ToolGroupConfig,
  width: number,
): string[] {
  if (width <= 0 || config.paddingY <= 0) return []
  const bgAnsi = resolveBgAnsi(theme, kind === 'error' ? config.colors.errorHeaderBg : config.colors.listBg)
  const rail = kind === 'error' ? theme.fg('error', '│') : foldListRail(theme)
  const line = paintFullWidthBar(rail, width, bgAnsi)
  return Array.from({ length: config.paddingY }, () => line)
}

/** 渲染折叠态下露出的单行失败摘要（带暗红底与左导轨） */
export function formatErrorPreviewRow(
  member: ToolGroupMember,
  theme: Theme,
  config: ToolGroupConfig,
  cwd: string,
  width: number,
): string {
  if (width <= 0) return ''

  const bgAnsi = resolveBgAnsi(theme, config.colors.errorHeaderBg)
  const rail = theme.fg('error', '│')
  const icon = config.showIcons ? renderMemberIcon(member, theme) : ''
  const iconPart = icon ? `${icon} ` : ''
  const name = theme.fg('error', displayToolName(member.toolName))
  const target = formatMemberTarget(member, cwd)
  const targetPart = target ? ` ${theme.fg('muted', target)}` : ''
  const reason = member.errorText ? `${sep(theme)}${theme.fg('error', cleanOneLine(member.errorText, MAX_ERROR_CHARS))}` : ''
  const content = truncateToWidth(`${rail}  ${theme.fg('error', '✗')} ${iconPart}${name}${targetPart}${reason}`, Math.max(1, width - 1))
  return paintFullWidthBar(content, width, bgAnsi)
}

/** 格式化毫秒耗时 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds === 60 ? `${minutes + 1}m0s` : `${minutes}m${seconds}s`
}

function buildMemberLineContent(
  member: ToolGroupMember,
  memberExpanded: boolean,
  prefix: string,
  theme: Theme,
  config: ToolGroupConfig,
  cwd: string,
  maxWidth: number,
  now: number,
): string {
  const safeWidth = Math.max(1, maxWidth)
  const arrow = foldChevron(memberExpanded, config.showIcons, theme)
  const status = foldStatusGlyph(member.status, theme)
  const icon = config.showIcons ? renderMemberIcon(member, theme) : ''
  const iconPart = icon ? `${icon} ` : ''
  const namePart = theme.fg(member.status === 'error' ? 'error' : 'toolTitle', displayToolName(member.toolName))

  const detail = formatMemberDetail(member, theme, config, cwd)
  const metric = formatMemberMetric(member, theme, config)
  const durationMs = member.status === 'running' && member.startedAt !== undefined
    ? Math.max(0, now - member.startedAt)
    : member.durationMs
  const right = config.showDuration && durationMs !== undefined
    ? theme.fg('dim', formatDuration(durationMs))
    : ''

  const leftParts = [`${prefix}${arrow} ${status} ${iconPart}${namePart}`]
  if (detail) leftParts.push(` ${detail}`)
  if (metric) leftParts.push(`${sep(theme)}${metric}`)
  const left = leftParts.join('')

  if (!right) return truncateToWidth(left, safeWidth)

  const rightWidth = visibleWidth(right)
  const minGap = 2
  const availableLeft = safeWidth - rightWidth - minGap
  if (availableLeft <= 8) return truncateToWidth(left, safeWidth)

  const trimmedLeft = visibleWidth(left) > availableLeft ? truncateToWidth(left, availableLeft) : left
  const gap = Math.max(minGap, safeWidth - visibleWidth(trimmedLeft) - rightWidth)
  return `${trimmedLeft}${' '.repeat(gap)}${right}`
}

function formatThinkingCountBadge(thinkingCount: number, theme: Theme, config: ToolGroupConfig): string {
  if (!config.showThinkingCount || thinkingCount <= 0) return ''
  const icon = config.showIcons ? `${paintToolIcon(theme, diagnosticIcon('hint'))} ` : ''
  const word = thinkingCount === 1 ? 'thought' : 'thoughts'
  return `${icon}${theme.fg('thinkingText', `${thinkingCount} ${word}`)}`
}

function extractThinkingPreview(text: string, streaming: boolean): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').replace(/\*\*(.+?)\*\*/g, '$1').trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return ''
  // 流式输出时优先展示最新一行，已完成时展示首行主旨
  const picked = streaming ? lines.at(-1)! : lines[0]!
  return cleanOneLine(picked, MAX_TARGET_CHARS)
}

function formatToolBreakdown(
  members: readonly ToolGroupMember[],
  theme: Theme,
  config: ToolGroupConfig,
  includeCodemodeChildren: boolean,
): string {
  const order: string[] = []
  const counts = new Map<string, number>()
  const rawNames = new Map<string, string>()
  const codemodeChildren: CodemodeNestedCall[] = []

  for (const member of members) {
    const key = displayToolName(member.toolName)
    if (!counts.has(key)) {
      order.push(key)
      rawNames.set(key, member.toolName)
    }
    counts.set(key, (counts.get(key) ?? 0) + 1)
    if (member.toolName === 'codemode' && member.codemodeCalls?.length) {
      for (const nested of member.codemodeCalls) codemodeChildren.push(nested)
    }
  }

  const visibleKinds = order.slice(0, config.maxSummaryItems)
  const hiddenKinds = order.length - visibleKinds.length
  const parts: string[] = []

  for (const kind of visibleKinds) {
    const count = counts.get(kind)!
    const icon = config.showIcons ? renderCategoryIcon(rawNames.get(kind) ?? kind, theme) : ''
    const prefix = icon ? `${icon} ` : ''
    let entry = `${prefix}${theme.fg('muted', `${kind}×${count}`)}`

    if (kind === 'codemode' && includeCodemodeChildren && config.showCodemodeChildren && codemodeChildren.length > 0) {
      const childSummary = formatNestedCounts(codemodeChildren, config.maxCodemodeSummaryItems, theme, config.showIcons)
      if (childSummary) {
        entry += ` ${theme.fg('dim', '(')}${childSummary}${theme.fg('dim', ')')}`
      }
    }
    parts.push(entry)
  }

  if (hiddenKinds > 0) {
    parts.push(theme.fg('dim', `+${hiddenKinds}`))
  }

  return parts.join(sep(theme))
}

function formatNestedCounts(
  calls: readonly CodemodeNestedCall[],
  maxItems: number,
  theme: Theme,
  showIcons: boolean,
): string {
  const order: string[] = []
  const counts = new Map<string, number>()
  const rawNames = new Map<string, string>()
  let failed = 0

  for (const call of calls) {
    const name = displayToolName(call.name)
    if (!counts.has(name)) {
      order.push(name)
      rawNames.set(name, call.name)
    }
    counts.set(name, (counts.get(name) ?? 0) + 1)
    if (call.status === 'error') failed++
  }

  const shown = order.slice(0, maxItems).map((name) => {
    const icon = showIcons ? renderCategoryIcon(rawNames.get(name) ?? name, theme) : ''
    const prefix = icon ? `${icon} ` : ''
    return `${prefix}${theme.fg('muted', `${name}×${counts.get(name)!}`)}`
  })
  const hidden = order.length - shown.length
  if (hidden > 0) shown.push(theme.fg('dim', `+${hidden}`))
  if (failed > 0) shown.push(theme.fg('error', `${failed} failed`))
  return shown.join(showIcons ? sep(theme) : ' ')
}

function formatMemberDetail(
  member: ToolGroupMember,
  theme: Theme,
  config: ToolGroupConfig,
  cwd: string,
): string {
  if (member.toolName === 'codemode') {
    if (config.showCodemodeChildren && member.codemodeCalls?.length) {
      const nested = formatNestedCounts(member.codemodeCalls, config.maxCodemodeSummaryItems, theme, config.showIcons)
      if (nested) return nested
    }
    const snippet = extractCodemodeSnippet(member.args)
    return snippet ? theme.fg('muted', snippet) : ''
  }

  const target = formatMemberTarget(member, cwd)
  return target ? theme.fg('muted', target) : ''
}

function formatMemberTarget(member: ToolGroupMember, cwd: string): string {
  const args = member.args && typeof member.args === 'object' ? member.args as Record<string, unknown> : undefined
  if (!args) return ''

  const name = member.toolName.toLowerCase()
  if (name === 'bash' || name === 'powershell') {
    const command = toolCommand(args)
    return command ? cleanOneLine(command, MAX_TARGET_CHARS) : ''
  }

  if (name === 'read') {
    const path = toolPath(args)
    if (!path) return ''
    const short = shortenDisplayPath(path, cwd)
    const range = formatReadRange(args)
    return range ? `${short}:${range}` : short
  }

  if (name === 'edit' || name === 'write' || name === 'ls') {
    const path = toolPath(args)
    return path ? shortenDisplayPath(path, cwd) : ''
  }

  if (name === 'grep' || name === 'find') {
    const pattern = firstStringField(args, ['pattern', 'query', 'glob'])
    const path = toolPath(args)
    const shortPath = path ? shortenDisplayPath(path, cwd) : ''
    if (pattern && shortPath) return cleanOneLine(`"${pattern}" in ${shortPath}`, MAX_TARGET_CHARS)
    if (pattern) return cleanOneLine(`"${pattern}"`, MAX_TARGET_CHARS)
    return shortPath
  }

  const generic = firstStringField(args, ['path', 'file_path', 'filePath', 'command', 'pattern', 'query', 'url', 'task', 'agent', 'prompt'])
  if (!generic) return ''
  return looksLikePath(generic) ? shortenDisplayPath(generic, cwd) : cleanOneLine(generic, MAX_TARGET_CHARS)
}

function formatMemberMetric(member: ToolGroupMember, theme: Theme, config: ToolGroupConfig): string {
  if (member.status === 'running') {
    if (member.toolName === 'codemode' && member.codemodeCalls?.length) {
      const running = member.codemodeCalls.findLast((item) => item.status === 'running')
      if (running) {
        const icon = config.showIcons ? renderCategoryIcon(running.name, theme) : ''
        const prefix = icon ? `${icon} ` : ''
        return `${prefix}${theme.fg('warning', `${displayToolName(running.name)}…`)}`
      }
    }
    return theme.fg('warning', 'running…')
  }

  if (member.status === 'error') {
    return member.errorText
      ? theme.fg('error', cleanOneLine(member.errorText, 48))
      : theme.fg('error', 'failed')
  }

  if (member.toolName === 'edit') {
    const diff = (member.details as EditToolDetails | undefined)?.diff
    if (typeof diff === 'string') {
      const stats = countDiffLines(diff)
      if (stats.added > 0 || stats.removed > 0) {
        const parts: string[] = []
        if (stats.added > 0) parts.push(theme.fg('toolDiffAdded', `+${stats.added}`))
        if (stats.removed > 0) parts.push(theme.fg('toolDiffRemoved', `-${stats.removed}`))
        return parts.join(' ')
      }
    }
  }

  if (member.toolName === 'codemode' && member.codemodeCalls?.length) {
    const total = member.codemodeCalls.length
    return theme.fg('dim', `${total} ${total === 1 ? 'step' : 'steps'}`)
  }

  const textLines = countResultLines(member.resultContent)
  if (textLines > 0 && (member.toolName === 'read' || member.toolName === 'grep' || member.toolName === 'find' || member.toolName === 'ls')) {
    return theme.fg('dim', `${textLines} ${textLines === 1 ? 'line' : 'lines'}`)
  }

  return ''
}

function renderMemberIcon(member: ToolGroupMember, theme: Theme): string {
  if (member.toolName === 'codemode') {
    const icon = uiIcon('code') ?? toolIcon('tool')!
    return paintToolIcon(theme, icon)
  }
  const path = toolPath(member.args)
  const command = commandIconKey(toolCommand(member.args))
  const icon = toolIcon(member.toolName, path, command) ?? toolIcon('tool')!
  return paintToolIcon(theme, icon)
}

function renderCategoryIcon(name: string, theme: Theme): string {
  const icon = categoryIcon(name)
  return icon ? paintToolIcon(theme, icon) : ''
}

function categoryIcon(name: string): ToolIcon | undefined {
  const lower = name.toLowerCase()
  if (lower === 'codemode') return uiIcon('code') ?? toolIcon('tool')
  // 汇总行不带文件路径时，edit 用 vv-icons 的 rename（󰏫）与 read/write 区分
  if (lower === 'edit') return uiIcon('rename') ?? toolIcon('edit')
  return toolIcon(lower) ?? toolIcon('tool')
}

function groupStatus(group: ToolGroup): MemberStatus {
  if (group.hasRunning) return 'running'
  if (group.errorCount > 0) return 'error'
  return 'ok'
}

function liveGroupDuration(group: ToolGroup, now: number): number | undefined {
  let earliest = Infinity
  for (const member of group.members) {
    if (member.startedAt !== undefined && member.startedAt < earliest) earliest = member.startedAt
  }
  return Number.isFinite(earliest) ? Math.max(0, now - earliest) : group.durationMs
}

function sep(theme: Theme): string {
  return theme.fg('dim', ' · ')
}

function displayToolName(name: string): string {
  if (name.startsWith('mcp__')) {
    const parts = name.split('__')
    if (parts.length >= 3) return `${parts[1]}:${parts.slice(2).join('__')}`
  }
  return name
}

function formatReadRange(args: Record<string, unknown>): string {
  const offset = typeof args.offset === 'number' && Number.isInteger(args.offset) && args.offset > 0 ? args.offset : undefined
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : undefined
  if (offset !== undefined && limit !== undefined) return `${offset}-${offset + limit - 1}`
  if (offset !== undefined) return `${offset}+`
  if (limit !== undefined) return `1-${limit}`
  return ''
}

function extractCodemodeSnippet(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const code = (args as { code?: unknown }).code
  if (typeof code !== 'string') return ''
  for (const rawLine of code.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('// @options:')) continue
    return cleanOneLine(line, 64)
  }
  return ''
}

function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}

function countResultLines(content: readonly ContentBlock[] | undefined): number {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const trimmed = block.text.trim()
    if (!trimmed) continue
    total += trimmed.split(/\r?\n/).length
  }
  return total
}

function shortenDisplayPath(rawPath: string, cwd: string): string {
  const cleaned = cleanOneLine(rawPath, MAX_TARGET_CHARS * 2)
  if (!cleaned) return ''
  if (cwd && cleaned.startsWith(cwd)) {
    const rel = relative(cwd, cleaned)
    if (rel && !rel.startsWith('..')) return cleanOneLine(rel, MAX_TARGET_CHARS)
  }
  const home = homedir()
  if (home && cleaned.startsWith(home)) {
    return cleanOneLine(`~${cleaned.slice(home.length)}`, MAX_TARGET_CHARS)
  }
  return cleanOneLine(cleaned, MAX_TARGET_CHARS)
}

function firstStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

function looksLikePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('~/') || value.startsWith('./')
}

function cleanOneLine(value: string, maxChars: number): string {
  const single = value
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (single.length <= maxChars) return single
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`
}
