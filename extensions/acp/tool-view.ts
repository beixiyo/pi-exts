import type { SessionUpdate, ToolCallStatus, ToolKind } from '@agentclientprotocol/sdk'
import type { Theme } from '@earendil-works/pi-coding-agent'
import { Container, MouseRegion, truncateToWidth, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import {
  type BgSpec,
  foldChevron,
  foldHeaderAccent,
  foldHeaderRail,
  foldListRail,
  foldStatusGlyph,
  type FoldStatus,
  paintFullWidthBar,
  paintPaddedFoldBar,
  resolveBgAnsi,
} from '../../lib/fold-bar'
import { type CommandIconKey, commandIconKey, paintToolIcon, toolCommand, toolIcon } from '../../lib/tool-icons'

/** 只显示在 Pi 时间线，不作为对话消息发送给模型 */
export const ACP_TOOLS_ENTRY = 'pi-acp-tools-v1'

/** 仅记录实时视图的锚点 ID；不往会话文件写中间工具内容 */
export const ACP_TOOLS_LIVE_ENTRY = 'pi-acp-tools-live-v1'

const MAX_CARDS = 40
const MAX_TOOL_BODY_ROWS = 20
const TOOL_BODY_HEIGHT_RATIO = 0.6
const MAX_BREAKDOWN_KINDS = 4

const HEADER_BG: BgSpec = { kind: 'token', token: 'selectedBg' }
const ERROR_HEADER_BG: BgSpec = { kind: 'token', token: 'toolErrorBg' }
const LIST_BG: BgSpec = { kind: 'token', token: 'customMessageBg' }

const kinds: Record<ToolKind, string> = {
  execute: 'sh',
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Search',
  fetch: 'Fetch',
  think: 'Think',
  switch_mode: 'Mode',
  other: 'Tool',
}

/** 合并后端工具状态；每轮只写一份有大小上限的终态快照 */
export function createAcpToolView() {
  const calls = new Map<string, ToolCard>()
  let omitted = 0
  let revision = 0

  function update(value: SessionUpdate): boolean {
    if (value.sessionUpdate !== 'tool_call' && value.sessionUpdate !== 'tool_call_update') return false
    revision++
    let card = calls.get(value.toolCallId)
    if (!card) {
      if (calls.size >= MAX_CARDS) {
        // 优先淘汰结束的卡片，保留活跃工具的增量状态
        const ended = [...calls].find(([, item]) => terminal(item.status))?.[0]
        calls.delete(ended ?? calls.keys().next().value!)
        omitted++
      }
      card = { id: clean(value.toolCallId, 120), title: '', label: 'Tool', paths: [], output: [] }
      calls.set(value.toolCallId, card)
    }
    const label = value.kind && Object.hasOwn(kinds, value.kind) ? kinds[value.kind] : undefined

    if (label) card.label = label
    if (value.title != null || (!card.title && value.name)) card.title = clean(value.title ?? value.name ?? '', 240)

    if (card.label === 'sh') {
      const command = typeof value.rawInput === 'string' ? value.rawInput : toolCommand(value.rawInput)
      const fromTitle = commandIconKey(value.title?.replace(/^\s*(?:\$\s+|run command:\s*)/i, ''))
      if (command !== undefined) card.commandIcon = commandIconKey(command)
      else if (fromTitle) card.commandIcon = fromTitle
    }

    if (value.status) card.status = value.status
    if (value.locations !== undefined) card.paths = (value.locations ?? []).slice(0, 3).map(({ path }) => clean(path, 400))
    if (value.content !== undefined) {
      card.output = []

      for (const block of value.content ?? []) {
        if (card.output.length >= 3) break
        if (block.type === 'diff') card.output.push(`Diff · ${clean(block.path, 400)}`)
        else if (block.type === 'content' && block.content.type === 'text' && block.content.text.trim()) {
          card.output.push(clean(block.content.text, 1500, true))
        }
      }
    }
    return true
  }

  function snapshot(): ToolSnapshot | undefined {
    return calls.size ? { cards: [...calls.values()], omitted } : undefined
  }

  function take(): ToolSnapshot | undefined {
    const result = snapshot()
    clear()
    return result
  }

  function clear() {
    revision++
    calls.clear()
    omitted = 0
  }

  return {
    update,
    take,
    clear,
    snapshot,
    get revision() {
      return revision
    },
  }
}

/** 实时面板保留整组工具；旧版锚点仍可延迟读取历史 */
export function renderLiveTools(
  view: ReturnType<typeof createAcpToolView>,
  isActive: () => boolean,
  expanded: boolean,
  cwd: string,
  theme: Theme,
  archived?: () => ToolSnapshot | undefined,
  archiveReady: () => boolean = () => true,
  options: ToolRenderOptions = {},
) {
  let version = -1
  let showLive: boolean | undefined
  let component: ReturnType<typeof renderToolSnapshot>

  function current() {
    const live = isActive()
    if (!live && !archiveReady()) return undefined
    if (showLive !== live || (live && version !== view.revision)) {
      showLive = live
      version = view.revision
      const snapshot = live ? view.snapshot() : archived?.()
      if (component) component.setSnapshot(snapshot, live)
      else component = renderToolSnapshot(snapshot, expanded, cwd, theme, { ...options, live })
    }
    if (options.toolsExpanded) component?.syncExpanded(options.toolsExpanded())
    return component
  }

  return {
    render: (width: number) => current()?.render(width) ?? [],
    handleMouse: (event: TuiMouseEvent) => current()?.handleMouse(event),
    invalidate() {
      showLive = undefined
    },
  }
}

/** 与 tool-group 统一的三层折叠视图，不注册工具，也不构造工具消息 */
export function renderToolSnapshot(data: ToolSnapshot | undefined, expanded: boolean, _cwd: string, theme: Theme, options: ToolRenderOptions = {}) {
  if (!data || !Array.isArray(data.cards) || !data.cards.length) return
  const group = new ToolGroup(expanded, theme, options)
  group.setSnapshot(data, options.live ?? false)
  return group
}

class ToolGroup extends Container {
  private data?: ToolSnapshot
  private live = false
  private expandDetails: boolean
  private readonly viewport: ToolViewport
  private readonly showIcons: boolean
  private readonly rows = new Map<string, AcpMemberRow>()

  constructor(private expanded: boolean, private readonly theme: Theme, options: ToolRenderOptions) {
    super()
    this.expandDetails = expanded
    this.viewport = new ToolViewport(theme, options)
    this.showIcons = options.showIcons !== false
  }

  syncExpanded(expanded: boolean) {
    if (expanded === this.expandDetails) return
    this.expanded = this.expandDetails = expanded
    for (const row of this.rows.values()) row.setExpanded(expanded)
    this.rebuild()
  }

  setSnapshot(data: ToolSnapshot | undefined, live: boolean) {
    this.data = data
    this.live = live
    const retained = new Set(data?.cards.map(({ id }) => id))
    for (const id of this.rows.keys()) if (!retained.has(id)) this.rows.delete(id)
    this.rebuild()
  }

  private rebuild() {
    this.clear()
    const { data, expanded, live, theme } = this
    if (!data?.cards.length) return

    const total = data.cards.length + data.omitted
    const failed = data.cards.filter((card) => card.status === 'failed').length
    const active = data.cards.findLast((card) => !terminal(card.status))
    const status: FoldStatus = live && active ? 'running' : failed > 0 ? 'error' : 'ok'
    const last = active ?? data.cards.at(-1)
    const label = last ? [cardLabel(last, this.showIcons), last.title].filter(Boolean).join(' ') : ''
    const icon = this.showIcons && last ? cardIcon(last) : undefined
    const lastPreview = label ? `${icon ? `${paintToolIcon(theme, icon)} ` : ''}${theme.fg('muted', clean(label, 260))}` : ''
    const breakdown = total > 1 ? formatCardBreakdown(data.cards, theme, this.showIcons) : ''

    const rail = foldHeaderRail(foldHeaderAccent(status), theme)
    const arrow = foldChevron(expanded, this.showIcons, theme)
    const glyph = foldStatusGlyph(status, theme)
    const activity = live && active ? active.status === 'pending' ? ' · waiting' : ' · running' : ''
    const failedPart = failed ? ` · ${failed} failed` : ''
    const rawTitle = `ACP · ${total} ${total === 1 ? 'tool' : 'tools'}${activity}${failedPart}`
    const title = theme.fg(failed ? 'error' : 'toolTitle', boldText(theme, rawTitle))
    const sep = theme.fg('dim', ' · ')
    const bgAnsi = resolveBgAnsi(theme, failed > 0 ? ERROR_HEADER_BG : HEADER_BG)

    this.addChild(
      new MouseRegion({
        render: (width) => {
          if (width <= 0) return []
          const lead = `${rail} ${arrow} ${glyph} ${title}`
          const innerWidth = Math.max(1, width - 1)
          let content = lead
          if (breakdown && lastPreview) {
            const full = `${lead}${sep}${breakdown}${sep}${lastPreview}`
            content = visibleWidth(full) <= innerWidth ? full : `${lead}${sep}${breakdown}`
          }
          else if (lastPreview) {
            content = `${lead}${sep}${lastPreview}`
          }
          else if (breakdown) {
            content = `${lead}${sep}${breakdown}`
          }
          return paintPaddedFoldBar(content, width, bgAnsi, { rail, paddingTop: 1, paddingBottom: 1 })
        },
        invalidate() {},
      }, (event) => {
        if (event.button !== 'left') return
        if (event.type === 'press') return { handled: true, render: false }
        if (event.type !== 'click') return
        this.expanded = !this.expanded
        this.rebuild()
        return { handled: true, render: true }
      }),
    )

    if (expanded) {
      this.viewport.body.clear()
      if (data.omitted > 0) {
        this.viewport.body.addChild({
          render: (width) => {
            if (width <= 0) return []
            const listBg = resolveBgAnsi(theme, LIST_BG)
            const text = `${foldListRail(theme)}  ${theme.fg('muted', `${data.omitted} earlier ACP tool records omitted`)}`
            return [paintFullWidthBar(text, width, listBg)]
          },
          invalidate() {},
        })
      }

      for (const record of data.cards.slice(0, MAX_CARDS)) {
        if (!record || typeof record.title !== 'string' || typeof record.label !== 'string') continue
        let row = this.rows.get(record.id)
        if (!row) {
          row = new AcpMemberRow(record, this.expandDetails, this.showIcons, theme)
          this.rows.set(record.id, row)
        }
        row.update(record, live)
        this.viewport.body.addChild(row)
      }
      this.addChild(this.viewport)
    }
  }
}

/** ACP 展开抽屉内的单条紧凑行 + 点击展开第 3 层输出详情 */
class AcpMemberRow {
  private title = ''
  private call = ''
  private icon: ReturnType<typeof toolIcon>
  private state = ''
  private status: FoldStatus = 'ok'
  private outputLines: string[] = []

  constructor(
    initial: ToolCard,
    private expanded: boolean,
    private readonly showIcons: boolean,
    private readonly theme: Theme,
  ) {
    this.update(initial, false)
  }

  setExpanded(expanded: boolean) {
    this.expanded = expanded
  }

  update(record: ToolCard, live: boolean) {
    this.title = clean(record.title, 240)
    this.call = clean(cardLabel(record, this.showIcons), 24)
    this.icon = this.showIcons ? cardIcon(record) : undefined
    this.status = record.status === 'failed'
      ? 'error'
      : terminal(record.status)
      ? 'ok'
      : live
      ? 'running'
      : 'ok'
    this.state = record.status === 'completed'
      ? 'Done'
      : record.status === 'failed'
      ? 'Failed'
      : !live
      ? 'Unfinished'
      : record.status === 'pending'
      ? 'Waiting'
      : 'Running'
    const merged = [...record.paths, ...record.output]
      .filter((line) => typeof line === 'string')
      .map((line) => clean(line, 1500, true))
      .join('\n')
    this.outputLines = merged ? merged.split('\n') : []
  }

  render(width: number): readonly string[] {
    if (width <= 0) return []
    const { theme } = this
    const listBg = resolveBgAnsi(theme, this.status === 'error' ? ERROR_HEADER_BG : LIST_BG)
    const rail = this.status === 'error' ? theme.fg('error', '│') : foldListRail(theme)
    const arrow = foldChevron(this.expanded, this.showIcons, theme)
    const glyph = foldStatusGlyph(this.status, theme)
    const iconPart = this.icon ? `${paintToolIcon(theme, this.icon)} ` : ''
    const primary = theme.fg(this.status === 'error' ? 'error' : 'toolTitle', boldText(theme, this.call || this.title))
    const stateText = theme.fg(this.status === 'error' ? 'error' : this.status === 'running' ? 'warning' : 'muted', `· ${this.state}`)
    const tail = this.call && this.title ? `  ${theme.fg('muted', this.title)}` : ''

    const header = paintFullWidthBar(`${rail}  ${arrow} ${glyph} ${iconPart}${primary} ${stateText}${tail}`, width, listBg)
    if (!this.expanded || this.outputLines.length === 0) return [header]

    const lines = [header]
    const detailBg = resolveBgAnsi(theme, LIST_BG)
    const detailRail = foldListRail(theme)
    for (const raw of this.outputLines) {
      const line = `${detailRail}     ${theme.fg('toolOutput', raw)}`
      lines.push(paintFullWidthBar(line, width, detailBg))
    }
    return lines
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.button !== 'left' || event.type !== 'click') return undefined
    this.expanded = !this.expanded
    return { handled: true, render: true }
  }

  invalidate() {}
}

/** 只裁剪详情区，摘要不参与滚动，始终可点击收起 */
class ToolViewport {
  readonly body = new Container()
  private offset = 0
  private total = 0
  private renderedOffset = 0
  private height = MAX_TOOL_BODY_ROWS

  constructor(private readonly theme: Theme, private readonly options: ToolRenderOptions) {}

  render(width: number): readonly string[] {
    const rows = this.options.terminalRows ? this.options.terminalRows() : process.stdout.rows
    this.height = this.options.scrollable?.() === false ? Infinity : rows && rows > 0
      ? Math.max(1, Math.min(MAX_TOOL_BODY_ROWS, Math.floor(rows * TOOL_BODY_HEIGHT_RATIO) - 2))
      : MAX_TOOL_BODY_ROWS
    const lines = this.body.render(width)
    this.total = lines.length
    this.offset = Math.min(this.offset, this.maxOffset)
    this.renderedOffset = this.offset
    if (!this.maxOffset) {
      if (lines.length === 0) return lines
      const padBg = resolveBgAnsi(this.theme, LIST_BG)
      return [...lines, paintFullWidthBar(foldListRail(this.theme), width, padBg)]
    }
    const visible = lines.slice(this.offset, this.offset + this.height)
    const position = `${foldListRail(this.theme)}  ${this.theme.fg('muted', `${this.offset + 1}–${this.offset + visible.length}/${this.total} · scroll for more`)}`
    const footerBg = resolveBgAnsi(this.theme, LIST_BG)
    return [...visible, paintFullWidthBar(truncateToWidth(position, width), width, footerBg)]
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type === 'wheel' && this.maxOffset) {
      const next = Math.max(0, Math.min(this.maxOffset, this.offset + (event.wheelDelta ?? 0)))
      if (next === this.offset) return // 到边界后把滚轮还给外层对话
      this.offset = next
      return { handled: true, render: true }
    }
    if (event.y < 0 || event.y >= Math.min(this.total, this.height)) return
    // Container 会用 screenY − y 计算真正的卡片位置；映射回未裁剪的行
    return this.body.handleMouse({ ...event, y: event.y + this.renderedOffset, height: this.total })
  }

  invalidate() {
    this.body.invalidate()
  }

  private get maxOffset() {
    return Math.max(0, this.total - this.height)
  }
}

function formatCardBreakdown(cards: readonly ToolCard[], theme: Theme, showIcons: boolean): string {
  const order: string[] = []
  const counts = new Map<string, number>()
  const icons = new Map<string, ReturnType<typeof toolIcon>>()

  for (const card of cards) {
    const label = card.label === 'Shell' ? 'sh' : card.label
    if (!counts.has(label)) {
      order.push(label)
      if (showIcons) icons.set(label, toolIcon(label))
    }
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }

  const sep = theme.fg('dim', ' · ')
  const parts = order.slice(0, MAX_BREAKDOWN_KINDS).map((name) => {
    const icon = icons.get(name)
    const prefix = icon ? `${paintToolIcon(theme, icon)} ` : ''
    return `${prefix}${theme.fg('muted', `${name}×${counts.get(name)!}`)}`
  })
  const hidden = order.length - MAX_BREAKDOWN_KINDS
  if (hidden > 0) parts.push(theme.fg('dim', `+${hidden}`))
  return parts.join(sep)
}

function boldText(theme: Theme, text: string): string {
  return typeof theme.bold === 'function' ? theme.bold(text) : text
}

function cardLabel(record: ToolCard, showIcons = false): string {
  const label = record.label === 'Shell' ? 'sh' : record.label
  return showIcons && label === 'sh' && record.title && cardCommand(record) ? '' : label
}

function cardCommand(record: ToolCard) {
  if (record.label === 'sh' || record.label === 'Shell') return record.commandIcon ?? commandIconKey(record.title)
}

function cardIcon(record: ToolCard) {
  return toolIcon(cardLabel(record), record.paths?.[0], cardCommand(record))
}

function terminal(status?: ToolCallStatus) {
  return status === 'completed' || status === 'failed'
}

function clean(text: string, max: number, multiline = false) {
  return text.slice(0, max).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (character) => multiline && character === '\n' ? '\n' : ' ').trim()
}

/** 持久化的展示数据，不保存 rawInput、rawOutput 或二进制内容 */
export interface ToolSnapshot {
  anchor?: string
  cards: ToolCard[]
  omitted: number
}

interface ToolRenderOptions {
  live?: boolean
  terminalRows?: () => number | undefined
  scrollable?: () => boolean
  toolsExpanded?: () => boolean
  showIcons?: boolean
}

interface ToolCard {
  id: string
  title: string
  label: string
  commandIcon?: CommandIconKey
  status?: ToolCallStatus
  paths: string[]
  output: string[]
}
