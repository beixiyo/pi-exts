import { DynamicBorder, type ExtensionCommandContext, type KeybindingsManager, type Theme } from '@earendil-works/pi-coding-agent'
import { matchesKey, truncateToWidth, type TUI, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { copyText } from '../../lib/clipboard'
import { paintFullWidthBar, resolveBgAnsi } from '../../lib/fold-bar'
import { formatKeyHintsBar } from '../../lib/key-hints'
import { plainText } from './logs'
import { isActive, type Task, type TaskRegistry } from './registry'
import { checkLabel, elapsed, summarize, taskBadge, taskStatus } from './renderer'

const MAX_LIST_ROWS = 10

/** 临时占用输入框位置，关闭后由 Pi 恢复编辑器 */
export function openPanel(ctx: ExtensionCommandContext, registry: TaskRegistry, task?: Task) {
  return ctx.ui.custom<void>(
    (tui, theme, keys, done) => createPanel({ registry, task, tui, theme, keys, done }),
    { blocked: { kind: 'question', message: 'Manage background tasks' } },
  )
}

/** 每次打开独立持有选择、确认对象与日志视口；关闭后未完成的读取不再更新 UI */
export function createPanel({ registry, task: initialTask, tui, theme, keys, done }: PanelOptions) {
  const border = new DynamicBorder((line) => theme.fg('accent', line))
  let selected: Task | undefined = initialTask ?? registry.list()[0]
  let detail: Detail | undefined
  let confirming: Task | undefined
  let notice = ''
  let disposed = false
  let pageSize = 1
  let startIndex = 0

  function update() {
    if (!disposed) tui.requestRender()
  }

  function report(error: unknown) {
    notice = plainText(error instanceof Error ? error.message : String(error))
    update()
  }

  async function refresh(view: Detail) {
    const { log } = view.task
    if (view.busy || view.offset || view.loaded === log.bytes) return
    const revision = log.bytes
    view.busy = true
    try {
      const tail = await log.tail(2000)
      if (detail !== view || disposed || view.offset) return
      view.loaded = revision
      view.output = tail.text.replace(/\t/g, '    ') || '(no output)'
      view.truncated = tail.truncated
      view.width = 0
    }
    catch (error) {
      if (detail !== view || disposed || view.offset) return
      view.loaded = revision
      view.output = `Cannot read log: ${plainText(String(error))}`
      view.width = 0
    }
    finally {
      view.busy = false
      if (view === detail) update()
    }
  }

  function show(item: Task) {
    selected = item
    detail = { task: item, offset: 0, width: 0, rows: [], output: 'Loading…' }
    registry.markSeen(item)
    void refresh(detail)
  }

  if (initialTask) show(initialTask)
  const timer = setInterval(() => {
    if (detail) void refresh(detail)
    update()
  }, 500)

  function move(delta: number) {
    if (detail) {
      const max = Math.max(0, detail.rows.length - pageSize)
      detail.offset = Math.max(0, Math.min(max, detail.offset - delta))
      if (!detail.offset) void refresh(detail)
      return
    }
    const items = registry.list()
    const index = selected ? items.indexOf(selected) : -1
    selected = items[Math.max(0, Math.min(index + delta, items.length - 1))]
  }

  function handleInput(data: string) {
    if (disposed) return
    notice = ''
    const back = keys.matches(data, 'tui.select.cancel')
    const enter = keys.matches(data, 'tui.select.confirm')
    if (confirming) {
      const target = confirming
      confirming = undefined
      if (enter) void registry.stop(target).catch(report)
    }
    else if (back || (detail && matchesKey(data, 'left'))) {
      if (!detail || initialTask) return done()
      detail = undefined
    }
    else if (keys.matches(data, 'tui.select.up')) move(-1)
    else if (keys.matches(data, 'tui.select.down')) move(1)
    else if (keys.matches(data, 'tui.select.pageUp')) move(-pageSize)
    else if (keys.matches(data, 'tui.select.pageDown')) move(pageSize)
    else if (detail && matchesKey(data, 'f')) move(Infinity)
    else if (selected) {
      if (!detail && enter) show(selected)
      else if (matchesKey(data, 'k') && selected.state.status === 'running') confirming = selected
      else if (matchesKey(data, 'r') && !isActive(selected.state)) {
        try {
          show(registry.rerun(selected))
        }
        catch (error) {
          report(error)
        }
      }
      else if (matchesKey(data, 'y')) {
        const target = selected
        void copyText(target.log.file).then(() => {
          if (target !== selected || disposed) return
          notice = 'Log path copied'
          update()
        }, report)
      }
    }
    update()
  }

  function footer(width: number) {
    if (confirming) {
      return theme.fg('warning', ` Enter Stop · Esc Cancel   ${confirming.id} ${confirming.name}`)
    }
    if (notice) return theme.fg('warning', ` ${notice}`)
    const hints: [string, string][] = [['Esc', detail && !initialTask ? 'Back' : 'Close']]
    if (detail) hints.push(['f', 'Follow'])
    else if (selected) hints.push(['Enter', 'Logs'])
    if (selected) {
      if (selected.state.status === 'running') hints.push(['k', 'Stop'])
      else if (!isActive(selected.state)) hints.push(['r', 'Rerun'])
      hints.push(['y', 'Copy path'], ['↑↓', detail ? 'Scroll' : 'Select'])
    }
    while (hints.length > 1 && visibleWidth(formatKeyHintsBar(theme, hints)) > width) hints.pop()
    return formatKeyHintsBar(theme, hints)
  }

  function render(width: number) {
    // 给聊天记录、输入区间距和底部状态留出空间，避免全屏模式裁掉最后几行
    const rows = tui.terminal.rows
    const height = Math.max(3, Math.min(Math.floor(rows * 0.8), rows - 5))
    const edge = height >= 5 ? border.render(width) : []
    const split = (left: string, right: string) => {
      const space = width - visibleWidth(right) - 1
      if (space < 12) return left
      const title = truncateToWidth(left, space - 1)
      return title + ' '.repeat(space - visibleWidth(title)) + right
    }
    const header = [...edge]
    const body: string[] = []
    const view = detail
    const items = view ? [] : registry.list()
    if (view) {
      const item = view.task
      const badge = taskBadge(theme, item.state.status, taskStatus(item))
      const command = plainText(item.command).replace(/\s+/g, ' ')
      const title = item.name === command ? `$ ${command}` : item.name
      header.push(split(` ${badge}  ${theme.bold(title)}`, theme.fg('dim', `${item.id} · ${elapsed(item)}`)))
      if (height >= 7 && item.name !== command) header.push(theme.fg('muted', ` $ ${command}`))
      if (view.width !== width) {
        view.rows = wrapTextWithAnsi(view.output, Math.max(1, width - 2))
        view.width = width
      }
      const mode = view.offset ? 'Paused' : isActive(item.state) ? 'Following' : 'Output'
      if (height >= 6) header.push(theme.fg('dim', ` ${mode}${checkLabel(item)}${view.truncated ? ' · Earlier output omitted' : ''}`))
    }
    else {
      if (!selected || !items.includes(selected)) selected = items[0]
      const counts = summarize(items).text || `${items.length} total`
      header.push(split(theme.fg('accent', theme.bold(' Background tasks')), theme.fg('muted', counts)))
    }
    const bottom = [footer(width), ...edge]
    const available = height - header.length - bottom.length
    pageSize = view ? available : Math.min(MAX_LIST_ROWS, available)
    if (view) {
      view.offset = Math.min(view.offset, Math.max(0, view.rows.length - pageSize))
      const end = view.rows.length - view.offset
      for (const row of view.rows.slice(Math.max(0, end - pageSize), end)) body.push(` ${row}`)
    }
    else {
      const index = selected ? items.indexOf(selected) : 0
      if (index < startIndex) startIndex = index
      if (index >= startIndex + pageSize) startIndex = index - pageSize + 1
      startIndex = Math.min(startIndex, Math.max(0, items.length - pageSize))
      if (!items.length) body.push(theme.fg('muted', ' No tasks yet. Start one with /bg <command>'))
      for (const item of items.slice(startIndex, startIndex + pageSize)) {
        const active = item === selected
        const mark = !isActive(item.state) && item.state.visibility === 'unread' ? '•' : ' '
        const badge = taskBadge(theme, item.state.status)
        const left = `${active ? '›' : ' '}${mark} ${badge} ${item.name}`
        const right = theme.fg('dim', `${width >= 60 ? `${item.id}  ` : ''}${taskStatus(item)} · ${elapsed(item)}`)
        const row = split(left, right)
        body.push(active ? paintFullWidthBar(row, width, resolveBgAnsi(theme, { kind: 'token', token: 'selectedBg' })) : row)
      }
    }
    return [...header, ...body, ...bottom].map((row) => truncateToWidth(row, width))
  }

  return {
    capturesViewportInput: true,
    render,
    handleInput,
    invalidate() {
      if (detail) detail.width = 0
    },
    dispose() {
      disposed = true
      clearInterval(timer)
    },
  }
}

interface PanelOptions {
  registry: TaskRegistry
  task?: Task
  tui: TUI
  theme: Theme
  keys: KeybindingsManager
  done: () => void
}

interface Detail {
  task: Task
  offset: number
  output: string
  width: number
  rows: string[]
  busy?: boolean
  loaded?: number
  truncated?: boolean
}
