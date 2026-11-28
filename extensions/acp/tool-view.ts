import type { SessionUpdate, ToolCallStatus, ToolKind } from '@agentclientprotocol/sdk'
import { type Theme, ToolExecutionComponent, type ToolRenderResultOptions } from '@earendil-works/pi-coding-agent'
import { Container, MouseRegion, Text, truncateToWidth, type TUI, type TuiMouseEvent } from '@earendil-works/pi-tui'
import { type CommandIconKey, commandIconKey, paintToolIcon, toolCommand, toolIcon } from '../../lib/tool-icons'

/** 只显示在 Pi 时间线，不作为对话消息发送给模型 */
export const ACP_TOOLS_ENTRY = 'pi-acp-tools-v1'

/** 仅记录实时视图的锚点 ID；不往会话文件写中间工具内容 */
export const ACP_TOOLS_LIVE_ENTRY = 'pi-acp-tools-live-v1'

const MAX_CARDS = 40
const MAX_TOOL_BODY_ROWS = 20
const TOOL_BODY_HEIGHT_RATIO = 0.6
const chevron = { open: '', closed: '' }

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

// EntryRenderer 没有 TUI 句柄。此处只调用组件渲染方法；点击由宿主安排刷新，不创建第二个 TUI
const renderOnlyTui = { requestRender() {} } as TUI

/** 借用 Pi 原生工具卡壳和展开状态，不注册工具，也不构造工具消息 */
export function renderToolSnapshot(data: ToolSnapshot | undefined, expanded: boolean, cwd: string, theme: Theme, options: ToolRenderOptions = {}) {
  if (!data || !Array.isArray(data.cards) || !data.cards.length) return
  const group = new ToolGroup(expanded, cwd, theme, options)
  group.setSnapshot(data, options.live ?? false)
  return group
}

class ToolGroup extends Container {
  private data?: ToolSnapshot
  private live = false
  private expandDetails: boolean
  private readonly viewport: ToolViewport
  private readonly showIcons: boolean
  private readonly cards = new Map<string, ReturnType<typeof createToolCard>>()

  constructor(private expanded: boolean, private readonly cwd: string, private readonly theme: Theme, options: ToolRenderOptions) {
    super()
    this.expandDetails = expanded
    this.viewport = new ToolViewport(theme, options)
    this.showIcons = options.showIcons !== false
  }

  syncExpanded(expanded: boolean) {
    if (expanded === this.expandDetails) return
    this.expanded = this.expandDetails = expanded
    for (const { card } of this.cards.values()) card.setExpanded(expanded)
    this.rebuild()
  }

  setSnapshot(data: ToolSnapshot | undefined, live: boolean) {
    this.data = data
    this.live = live
    const retained = new Set(data?.cards.map(({ id }) => id))
    for (const id of this.cards.keys()) if (!retained.has(id)) this.cards.delete(id)
    this.rebuild()
  }

  private rebuild() {
    this.clear()
    const { data, expanded, live, theme } = this
    if (!data?.cards.length) return

    const total = data.cards.length + data.omitted
    const failed = data.cards.filter((card) => card.status === 'failed').length
    const active = data.cards.findLast((card) => !terminal(card.status))
    const last = active ?? data.cards.at(-1)
    const label = last ? [cardLabel(last, this.showIcons), last.title].filter(Boolean).join(' ') : ''
    const icon = this.showIcons && last ? cardIcon(last) : undefined
    const summary = label ? ` · ${icon ? `${paintToolIcon(theme, icon)} ` : ''}${theme.fg('muted', clean(label, 260))}` : ''
    const activity = live && active ? active.status === 'pending' ? ' · waiting' : ' · running' : ''
    const arrow = expanded ? (this.showIcons ? chevron.open : 'v') : (this.showIcons ? chevron.closed : '>')
    const title = `${arrow} ACP · ${total} ${total === 1 ? 'tool' : 'tools'}${activity}${failed ? ` · ${failed} failed` : ''}`

    this.addChild(
      new MouseRegion({
        render: (width) =>
          width > 0
            ? [truncateToWidth(` ${theme.fg(failed ? 'error' : 'toolTitle', title)}${summary}`, width)]
            : [],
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
      if (data.omitted > 0) this.viewport.body.addChild(new Text(`${data.omitted} earlier ACP tool records omitted`, 1, 0))

      for (const record of data.cards.slice(0, MAX_CARDS)) {
        if (!record || typeof record.title !== 'string' || typeof record.label !== 'string') continue
        let component = this.cards.get(record.id)
        if (!component) {
          component = createToolCard(record, this.cwd, this.expandDetails, this.showIcons)
          this.cards.set(record.id, component)
        }
        component.update(record, live)
        this.viewport.body.addChild(component.card)
      }
      this.addChild(this.viewport)
    }
  }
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
    if (!this.maxOffset) return lines
    const visible = lines.slice(this.offset, this.offset + this.height)
    const position = ` ${this.offset + 1}–${this.offset + visible.length}/${this.total} · scroll for more`
    return [...visible, truncateToWidth(this.theme.fg('muted', position), width)]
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

function createToolCard(initial: ToolCard, cwd: string, expanded: boolean, showIcons: boolean) {
  let icon: ReturnType<typeof toolIcon>
  let call = ''
  let title = ''
  let state = ''
  let output = ''
  const card = new ToolExecutionComponent(
    clean(initial.label, 24),
    initial.id,
    {},
    { showImages: false },
    {
      renderCall: (_args: unknown, theme: Theme) =>
        new Text(
          `${icon ? `${paintToolIcon(theme, icon)} ` : ''}${theme.fg('toolTitle', theme.bold(call || title))} ${theme.fg('muted', `· ${state}`)}${
            call && title ? `  ${title}` : ''
          }`,
          0,
          0,
        ),
      renderResult: (_result: unknown, options: ToolRenderResultOptions, theme: Theme) =>
        new Text(options.expanded ? theme.fg('toolOutput', output) : '', 0, 0),
    },
    renderOnlyTui,
    cwd,
  )
  card.setExpanded(expanded)
  return { card, update }

  function update(record: ToolCard, live: boolean) {
    title = clean(record.title, 240)
    call = clean(cardLabel(record, showIcons), 24)
    icon = showIcons ? cardIcon(record) : undefined
    state = record.status === 'completed' ? 'Done' : record.status === 'failed'
      ? 'Failed'
      : !live
      ? 'Unfinished'
      : record.status === 'pending'
      ? 'Waiting'
      : 'Running'
    output = [...record.paths, ...record.output].filter((line) => typeof line === 'string').map((line) => clean(line, 1500, true)).join('\n')
    card.updateResult({ content: [], isError: record.status === 'failed' }, !terminal(record.status))
  }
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
