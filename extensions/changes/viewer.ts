/**
 * /changes 交互式只读审阅面板
 *
 * - 支持三视角 Tab 循环：Last turn（最近一轮净改动）↔ Session（本会话累计净改动）↔ Git（纯只读工作区状态）
 * - 支持根据终端宽度自动切换双栏（Side-by-Side）/ 单栏（Unified）diff，并支持按 v 键手动切换
 * - 复用 diff-highlight 语法高亮/词级配色与 vv-icons 文件图标，支持外部编辑器打开、复制路径与二次确认重置基线
 * - 全程绝不执行任何 git 写操作
 */
import type { ExtensionCommandContext, Theme } from '@earendil-works/pi-coding-agent'
import { DynamicBorder } from '@earendil-works/pi-coding-agent'
import { fuzzyFilter, matchesKey, truncateToWidth, type TUI, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyText } from '../../lib/clipboard'
import { paintFullWidthBar, resolveBgAnsi } from '../../lib/fold-bar'
import { formatKeyHintsBar } from '../../lib/key-hints'
import { paintToolIcon, toolIcon } from '../../lib/tool-icons'
import { buildCmdWrapperSpawnSpec, buildExternalEditorSpawnSpec, resolveExternalEditorCommand, splitEditorCommand } from '../ask-user/external-editor'
import { loadConfig as loadDiffHighlightConfig } from '../diff-highlight/config'
import { getHighlightGrammarSig, resolveDiffPalette } from '../diff-highlight/render'
import { type DiffLayoutMode, renderAdaptiveDiffLines } from '../diff-highlight/split'
import type { ChangesConfig, ChangesViewMode } from './config'
import type { ChangeFileStatus, ChangeItem, FileDiffPayload, GitChangesResult } from './diff'

const MAX_LIST_ROWS = 7
const MIN_DIFF_ROWS = 6
const DEFAULT_TERM_ROWS = 32
const LAYOUT_CYCLE: readonly DiffLayoutMode[] = ['auto', 'split', 'unified']

/** 打开 /changes 交互式审阅面板 */
export function openChangesViewer(
  ctx: ExtensionCommandContext,
  options: ChangesViewerOptions,
): Promise<void> {
  return ctx.ui.custom<void>((tui, theme, _kb, done) => {
    return createChangesViewerComponent(tui, theme, options, done)
  })
}

/** 构造可独立单元测试的审阅面板组件 */
export function createChangesViewerComponent(
  tui: TUI,
  theme: Theme,
  options: ChangesViewerOptions,
  done: () => void,
) {
  const { config, cwd } = options
  const diffConfig = loadDiffHighlightConfig(undefined, { cwd, projectTrusted: options.projectTrusted })
  const availableModes: ChangesViewMode[] = config.gitView ? ['turn', 'session', 'git'] : ['turn', 'session']

  let mode: ChangesViewMode = availableModes.includes(config.defaultMode) ? config.defaultMode : 'turn'
  let layoutMode: DiffLayoutMode = config.diffLayout
  let activeRenderedLayout: 'split' | 'unified' = 'unified'
  let focusedDiff = false
  let filterActive = false
  let filterQuery = ''
  let selectedIndex = 0
  let listScroll = 0
  let diffScroll = 0
  let statusNotice = ''
  let confirmResetPending = false
  let externalEditorRunning = false

  let turnItems: ChangeItem[] = []
  let sessionItems: ChangeItem[] = []
  let gitResult: GitChangesResult = { inGitRepo: true, items: [] }
  let gitLoaded = false
  let gitLoading = false
  let currentHead = options.initialHead

  let diffLoading = false
  let activeDiffItemPath: string | undefined
  let activeDiffPayload: FileDiffPayload | undefined
  let renderedDiffWidth = -1
  let renderedDiffLayoutKey = ''
  let renderedDiffLines: string[] = []
  let diffSeq = 0
  let gitSeq = 0

  let lastLayout: ViewerLayout = { listStartY: 0, listEndY: 0, diffStartY: 0, diffEndY: 0, visibleStartIndex: 0 }

  const topBorder = new DynamicBorder((s: string) => theme.fg('accent', s))
  const bottomBorder = new DynamicBorder((s: string) => theme.fg('accent', s))

  const getAllItems = (): ChangeItem[] => {
    if (mode === 'turn') return turnItems
    if (mode === 'session') return sessionItems
    return gitResult.items
  }

  const getVisibleItems = (): ChangeItem[] => {
    const items = getAllItems()
    if (!filterQuery.trim()) return items
    return fuzzyFilter(items, filterQuery.trim(), (item) => `${item.displayPath} ${item.renamedFrom ?? ''}`)
  }

  const getSelectedItem = (): ChangeItem | undefined => {
    const items = getVisibleItems()
    if (items.length === 0) return undefined
    selectedIndex = Math.max(0, Math.min(selectedIndex, items.length - 1))
    return items[selectedIndex]
  }

  const invalidateDiffCache = () => {
    renderedDiffWidth = -1
    renderedDiffLayoutKey = ''
    renderedDiffLines = []
  }

  const loadSelectedDiff = (force = false) => {
    const item = getSelectedItem()
    if (!item) {
      diffSeq++
      activeDiffItemPath = undefined
      activeDiffPayload = undefined
      diffLoading = false
      diffScroll = 0
      invalidateDiffCache()
      return
    }
    if (!force && activeDiffItemPath === item.path && (activeDiffPayload !== undefined || diffLoading)) {
      return
    }

    const seq = ++diffSeq
    activeDiffItemPath = item.path
    activeDiffPayload = undefined
    diffLoading = true
    diffScroll = 0
    invalidateDiffCache()

    void item.loadDiff()
      .then((payload) => {
        if (seq !== diffSeq) return
        activeDiffPayload = payload
        diffLoading = false
        invalidateDiffCache()
        tui.requestRender()
      })
      .catch(() => {
        if (seq !== diffSeq) return
        activeDiffPayload = { note: 'Failed to compute diff' }
        diffLoading = false
        invalidateDiffCache()
        tui.requestRender()
      })
  }

  const reloadLocal = () => {
    turnItems = options.loadTurnChanges()
    sessionItems = options.loadSessionChanges()
    if (mode === 'turn' || mode === 'session') {
      const items = getVisibleItems()
      selectedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1)))
      loadSelectedDiff(true)
    }
  }

  const reloadGit = () => {
    if (!config.gitView) return
    const seq = ++gitSeq
    gitLoading = true
    tui.requestRender()

    void options.loadGitChanges()
      .then((res) => {
        if (seq !== gitSeq) return
        gitResult = res
        gitLoaded = true
        gitLoading = false
        if (mode === 'git') {
          const items = getVisibleItems()
          selectedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1)))
          loadSelectedDiff(true)
        }
        tui.requestRender()
      })
      .catch(() => {
        if (seq !== gitSeq) return
        gitResult = { inGitRepo: false, items: [], error: 'Could not load Git status. Press r to retry.' }
        if (mode === 'git') loadSelectedDiff(true)
        gitLoaded = true
        gitLoading = false
        tui.requestRender()
      })
  }

  const refreshAll = () => {
    reloadLocal()
    if (mode === 'git' || gitLoaded) reloadGit()
    void options.readCurrentHead?.().then((head) => {
      if (head !== currentHead) {
        currentHead = head
        tui.requestRender()
      }
    }).catch(() => {})
  }

  // 初始化数据
  reloadLocal()
  if (mode === 'git') reloadGit()
  void options.readCurrentHead?.().then((head) => {
    if (head !== currentHead) {
      currentHead = head
      tui.requestRender()
    }
  }).catch(() => {})

  const ensureDiffRendered = (width: number): readonly string[] => {
    const layoutKey = `${layoutMode}:${config.splitMinWidth}:${getHighlightGrammarSig()}`
    if (renderedDiffWidth === width && renderedDiffLayoutKey === layoutKey) return renderedDiffLines
    renderedDiffWidth = width
    renderedDiffLayoutKey = layoutKey
    if (!activeDiffPayload?.diffText) {
      renderedDiffLines = []
      return renderedDiffLines
    }
    const palette = resolveDiffPalette(theme, diffConfig)
    const rendered = renderAdaptiveDiffLines(activeDiffPayload.diffText, activeDiffItemPath, theme, Math.max(1, width), {
      layout: layoutMode,
      splitMinWidth: config.splitMinWidth,
      diffConfig,
      palette,
      outerBgRestore: '\x1b[49m',
    })
    activeRenderedLayout = rendered.layout
    renderedDiffLines = rendered.lines
    return renderedDiffLines
  }

  const getDiffViewportRows = (listVisibleCount: number, hasHeadNotice: boolean, hasFilterRow: boolean, hasStatusNotice: boolean): number => {
    const termRows = tui.terminal?.rows && tui.terminal.rows > 0 ? tui.terminal.rows : DEFAULT_TERM_ROWS
    const overhead = 10
      + (hasHeadNotice ? 1 : 0)
      + (hasFilterRow ? 1 : 0)
      + (hasStatusNotice ? 1 : 0)
      + (focusedDiff ? 0 : listVisibleCount)
    return Math.max(MIN_DIFF_ROWS, termRows - overhead)
  }

  const clampDiffScroll = (totalLines: number, viewportRows: number) => {
    const maxOffset = Math.max(0, totalLines - viewportRows)
    diffScroll = Math.max(0, Math.min(diffScroll, maxOffset))
  }

  const selectByIndex = (nextIndex: number) => {
    const items = getVisibleItems()
    if (items.length === 0) {
      selectedIndex = 0
      listScroll = 0
      loadSelectedDiff()
      return
    }
    const clamped = Math.max(0, Math.min(nextIndex, items.length - 1))
    const changed = clamped !== selectedIndex
    selectedIndex = clamped
    const listWindow = Math.min(MAX_LIST_ROWS, Math.max(1, items.length))
    if (selectedIndex < listScroll) listScroll = selectedIndex
    else if (selectedIndex >= listScroll + listWindow) listScroll = selectedIndex - listWindow + 1
    if (changed) {
      confirmResetPending = false
      loadSelectedDiff(true)
    }
  }

  const openSelectedInEditor = async () => {
    if (externalEditorRunning) return
    const item = getSelectedItem()
    if (!item) return
    if (!existsSync(item.path)) {
      statusNotice = `File does not exist on disk: ${item.displayPath}`
      tui.requestRender()
      return
    }

    const command = options.externalEditorCommand
      ?? resolveExternalEditorCommand({ cwd, projectTrusted: options.projectTrusted ?? false })
    const parsed = splitEditorCommand(command)
    if (!parsed.ok) {
      statusNotice = parsed.message
      tui.requestRender()
      return
    }

    externalEditorRunning = true
    statusNotice = ''
    tui.stop?.()
    try {
      const [editor, ...editorArgs] = parsed.args
      const exit = await launchFileInEditor(editor!, editorArgs, item.path, cwd)
      statusNotice = exit !== 0
        ? `Editor exited with ${exit === null ? 'launch error' : String(exit)}`
        : `Reloaded after editing ${item.displayPath}`
    }
    finally {
      externalEditorRunning = false
      tui.start?.()
      refreshAll()
      tui.requestRender(true)
    }
  }

  const copySelectedPath = () => {
    const item = getSelectedItem()
    if (!item) return
    void copyText(item.displayPath)
      .then(() => {
        statusNotice = `Copied path: ${item.displayPath}`
        tui.requestRender()
      })
      .catch(() => {
        statusNotice = 'Copy failed (clipboard unavailable)'
        tui.requestRender()
      })
  }

  const triggerReset = () => {
    if (mode === 'git') {
      statusNotice = 'Switch to Last turn or Session tab to reset cache baseline'
      tui.requestRender()
      return
    }
    if (!confirmResetPending) {
      confirmResetPending = true
      statusNotice = 'Press R again to clear current session baseline (files & git untouched)'
      tui.requestRender()
      return
    }
    confirmResetPending = false
    options.resetSessionBaseline(currentHead)
    filterQuery = ''
    filterActive = false
    focusedDiff = false
    reloadLocal()
    statusNotice = 'Session baseline reset'
    tui.requestRender()
  }

  const renderHeader = (width: number, visibleItems: readonly ChangeItem[]): string => {
    const turnTab = mode === 'turn'
      ? theme.fg('accent', theme.bold(`[Last turn (${turnItems.length})]`))
      : theme.fg('muted', `Last turn (${turnItems.length})`)
    const sessionTab = mode === 'session'
      ? theme.fg('accent', theme.bold(`[Session (${sessionItems.length})]`))
      : theme.fg('muted', `Session (${sessionItems.length})`)
    const gitCount = gitLoaded && !gitResult.error ? gitResult.items.length : undefined
    const gitTab = config.gitView
      ? `  ${
        mode === 'git'
          ? theme.fg('accent', theme.bold(`[Git read-only${gitCount !== undefined ? ` (${gitCount})` : ''}]`))
          : theme.fg('muted', `Git${gitCount !== undefined ? ` (${gitCount})` : ''}`)
      }`
      : ''

    const totalAdded = visibleItems.reduce((sum, item) => sum + item.added, 0)
    const totalRemoved = visibleItems.reduce((sum, item) => sum + item.removed, 0)
    const statsParts: string[] = []
    if (visibleItems.length > 0) statsParts.push(theme.fg('dim', `${visibleItems.length} ${visibleItems.length === 1 ? 'file' : 'files'}`))
    if (totalAdded > 0) statsParts.push(theme.fg('toolDiffAdded', `+${totalAdded}`))
    if (totalRemoved > 0) statsParts.push(theme.fg('toolDiffRemoved', `-${totalRemoved}`))
    const right = statsParts.join(' ')

    const left = ` ${theme.fg('accent', theme.bold('Changes'))}  ${turnTab}  ${sessionTab}${gitTab}`
    if (!right) return truncateToWidth(left, width)

    const rightW = visibleWidth(right)
    const availLeft = width - rightW - 3
    if (availLeft <= 10) return truncateToWidth(left, width)
    const trimmedLeft = visibleWidth(left) > availLeft ? truncateToWidth(left, availLeft) : left
    const gap = Math.max(2, width - visibleWidth(trimmedLeft) - rightW - 1)
    return `${trimmedLeft}${' '.repeat(gap)}${right}`
  }

  const renderFileRow = (item: ChangeItem, isSelected: boolean, width: number): string => {
    const pointer = isSelected ? theme.fg('accent', '▸') : ' '
    const badge = formatStatusBadge(item.status, theme)
    const sessionDot = mode === 'git'
      ? (item.inSession ? `${theme.fg('accent', '●')} ` : '  ')
      : ''
    const icon = config.showIcons ? renderFileIcon(item.path, theme) : ''
    const iconPart = icon ? `${icon} ` : ''
    const pathText = item.renamedFrom ? `${item.renamedFrom} → ${item.displayPath}` : item.displayPath
    const styledPath = isSelected ? theme.fg('text', theme.bold(pathText)) : theme.fg('text', pathText)

    const statParts: string[] = []
    if (item.added > 0) statParts.push(theme.fg('toolDiffAdded', `+${item.added}`))
    if (item.removed > 0) statParts.push(theme.fg('toolDiffRemoved', `-${item.removed}`))
    if (statParts.length === 0 && item.note) statParts.push(theme.fg('dim', item.note.split(' — ')[0]!))
    const right = statParts.join(' ')

    const left = ` ${pointer} ${badge} ${sessionDot}${iconPart}${styledPath}`
    let content: string
    if (!right) {
      content = truncateToWidth(left, Math.max(1, width - 1))
    }
    else {
      const rightW = visibleWidth(right)
      const availLeft = Math.max(1, width - rightW - 3)
      const trimmedLeft = visibleWidth(left) > availLeft ? truncateToWidth(left, availLeft) : left
      const gap = Math.max(2, width - 1 - visibleWidth(trimmedLeft) - rightW)
      content = `${trimmedLeft}${' '.repeat(gap)}${right}`
    }

    if (!isSelected) return truncateToWidth(content, width)
    const bgAnsi = resolveBgAnsi(theme, { kind: 'token', token: 'selectedBg' })
    return paintFullWidthBar(content, width, bgAnsi)
  }

  const render = (width: number): string[] => {
    if (width <= 0) return []
    const lines: string[] = []
    const visibleItems = getVisibleItems()
    const selected = getSelectedItem()
    const headAtStart = options.getHeadAtStart?.()
    const headMoved = Boolean(
      mode === 'session'
        && headAtStart
        && currentHead
        && headAtStart !== currentHead,
    )
    const hasFilterRow = filterActive || filterQuery.length > 0
    const hasStatusNotice = statusNotice.length > 0

    lines.push(...topBorder.render(width))
    lines.push(renderHeader(width, visibleItems))

    if (headMoved) {
      lines.push(truncateToWidth(
        theme.fg('warning', ` HEAD moved (${headAtStart} → ${currentHead}) · press R twice to reset baseline`),
        width,
      ))
    }

    if (hasFilterRow) {
      const cursor = filterActive ? theme.fg('accent', '█') : ''
      lines.push(truncateToWidth(` ${theme.fg('accent', 'filter:')} ${filterQuery}${cursor}`, width))
    }

    const listWindow = Math.min(MAX_LIST_ROWS, Math.max(1, visibleItems.length))
    if (selectedIndex < listScroll) listScroll = selectedIndex
    else if (selectedIndex >= listScroll + listWindow) listScroll = Math.max(0, selectedIndex - listWindow + 1)
    listScroll = Math.max(0, Math.min(listScroll, Math.max(0, visibleItems.length - listWindow)))

    const listStartY = lines.length
    let listVisibleCount = 0

    if (!focusedDiff) {
      if (mode === 'git' && gitLoading && !gitLoaded) {
        lines.push(theme.fg('dim', ' Loading read-only git status...'))
        listVisibleCount = 1
      }
      else if (mode === 'git' && gitResult.error) {
        lines.push(theme.fg('warning', ` ${gitResult.error}`))
        listVisibleCount = 1
      }
      else if (mode === 'git' && !gitResult.inGitRepo) {
        lines.push(theme.fg('dim', ' Not inside a git repository'))
        listVisibleCount = 1
      }
      else if (visibleItems.length === 0) {
        const emptyText = filterQuery
          ? ` No files matching "${filterQuery}"`
          : mode === 'turn'
          ? ' No net file changes archived in the last turn'
          : mode === 'session'
          ? ' No net file changes recorded in this session yet'
          : ' Working tree is clean (HEAD)'
        lines.push(theme.fg('dim', emptyText))
        listVisibleCount = 1
      }
      else {
        const slice = visibleItems.slice(listScroll, listScroll + listWindow)
        for (let i = 0; i < slice.length; i++) {
          const idx = listScroll + i
          lines.push(renderFileRow(slice[i]!, idx === selectedIndex, width))
        }
        listVisibleCount = slice.length
        if (visibleItems.length > listWindow) {
          lines.push(theme.fg('dim', ` ${listScroll + 1}–${listScroll + slice.length}/${visibleItems.length} files`))
          listVisibleCount += 1
        }
      }
    }
    const listEndY = lines.length

    const diffViewportRows = getDiffViewportRows(listVisibleCount, headMoved, hasFilterRow, hasStatusNotice)
    const diffLeadPad = width > 2 ? ' ' : ''
    const innerDiffWidth = Math.max(1, width - diffLeadPad.length)
    const diffLines = selected ? ensureDiffRendered(innerDiffWidth) : []
    clampDiffScroll(diffLines.length, diffViewportRows)

    lines.push(theme.fg('borderMuted', '─'.repeat(width)))
    if (selected) {
      const metaParts: string[] = []
      if (selected.sources.length > 0) metaParts.push(selected.sources.join('/'))
      if (selected.touchCount > 1) metaParts.push(`${selected.touchCount} edits`)
      if (mode === 'git' && selected.inSession) metaParts.push('in session')
      if (diffLines.length > 0) {
        const layoutLabel = layoutMode === 'auto' ? `auto:${activeRenderedLayout}` : activeRenderedLayout
        metaParts.push(layoutLabel)
        const endLine = Math.min(diffLines.length, diffScroll + diffViewportRows)
        metaParts.push(`${diffScroll + 1}–${endLine}/${diffLines.length}`)
      }
      const meta = metaParts.length > 0 ? theme.fg('dim', ` · ${metaParts.join(' · ')}`) : ''
      const badge = formatStatusBadge(selected.status, theme)
      const modeTag = focusedDiff ? `${theme.fg('accent', '[Focus]')} ` : ''
      lines.push(truncateToWidth(` ${modeTag}${badge} ${theme.fg('toolTitle', theme.bold(selected.displayPath))}${meta}`, width))
    }
    else {
      lines.push(theme.fg('dim', ' Preview'))
    }

    const diffStartY = lines.length
    if (selected) {
      if (diffLoading) {
        lines.push(theme.fg('dim', ' Computing diff...'))
      }
      else if (diffLines.length > 0) {
        const slice = diffLines.slice(diffScroll, diffScroll + diffViewportRows)
        for (const row of slice) {
          lines.push(`${diffLeadPad}${row}`)
        }
      }
      else if (activeDiffPayload?.note) {
        lines.push(theme.fg('dim', ` ${activeDiffPayload.note}`))
      }
      else {
        lines.push(theme.fg('dim', ' (no textual diff)'))
      }
    }
    else {
      lines.push(theme.fg('dim', ' Select a modified file to inspect its net diff'))
    }
    const diffEndY = lines.length

    if (hasStatusNotice) {
      lines.push(truncateToWidth(theme.fg('warning', ` ${statusNotice}`), width))
    }

    const helpLine = filterActive
      ? formatKeyHintsBar(theme, [
        ['type', 'to filter'],
        ['⏎', 'apply'],
        ['⌃U', 'clear'],
        ['esc', 'exit filter'],
      ])
      : focusedDiff
      ? formatKeyHintsBar(theme, [
        ['↑↓/jk', 'scroll'],
        ['⌃D/⌃U', 'page'],
        ['v', 'layout'],
        ['e', 'edit'],
        ['y', 'copy'],
        ['⏎/esc', 'back'],
        ['q', 'close'],
      ])
      : formatKeyHintsBar(theme, [
        ['↑↓/jk', 'file'],
        ['J/K ⌃D/⌃U', 'scroll'],
        ['⏎', 'focus'],
        ['Tab', 'mode'],
        ['v', 'layout'],
        ['/', 'filter'],
        ['e', 'edit'],
        ['y', 'copy'],
        ['R', 'reset'],
        ['esc', 'close'],
      ])
    lines.push(truncateToWidth(helpLine, width))
    lines.push(...bottomBorder.render(width))

    lastLayout = { listStartY, listEndY, diffStartY, diffEndY, visibleStartIndex: listScroll }
    // Pi 在主屏模式下会因任一行超宽而终止渲染，空态、异步提示和搜索词也必须受限
    return lines.map((line) => truncateToWidth(line, width))
  }

  const scrollDiffBy = (delta: number) => {
    const step = Math.trunc(delta)
    if (!step) return
    diffScroll = Math.max(0, diffScroll + step)
    tui.requestRender()
  }

  const handleInput = (data: string) => {
    if (externalEditorRunning) return

    if (filterActive) {
      if (matchesKey(data, 'escape')) {
        filterActive = false
        filterQuery = ''
        selectedIndex = 0
        listScroll = 0
        loadSelectedDiff(true)
        tui.requestRender()
        return
      }
      if (matchesKey(data, 'enter')) {
        filterActive = false
        tui.requestRender()
        return
      }
      if (data === '\x15') {
        filterQuery = ''
        selectedIndex = 0
        listScroll = 0
        loadSelectedDiff(true)
        tui.requestRender()
        return
      }
      if (data === '\x7f' || data === '\b') {
        filterQuery = filterQuery.slice(0, -1)
        selectedIndex = 0
        listScroll = 0
        loadSelectedDiff(true)
        tui.requestRender()
        return
      }
      if (data && !/[\x00-\x1f\x7f-\x9f]/.test(data)) {
        filterQuery += data
        selectedIndex = 0
        listScroll = 0
        loadSelectedDiff(true)
        tui.requestRender()
      }
      return
    }

    if (data !== 'R') confirmResetPending = false

    if (matchesKey(data, 'escape')) {
      if (focusedDiff) {
        focusedDiff = false
        tui.requestRender()
        return
      }
      if (filterQuery) {
        filterQuery = ''
        selectedIndex = 0
        listScroll = 0
        loadSelectedDiff(true)
        tui.requestRender()
        return
      }
      done()
      return
    }

    if (data === 'q' || matchesKey(data, 'ctrl+c')) {
      done()
      return
    }

    if (data === '\t') {
      const idx = availableModes.indexOf(mode)
      mode = availableModes[(idx + 1) % availableModes.length]!
      focusedDiff = false
      filterQuery = ''
      selectedIndex = 0
      listScroll = 0
      statusNotice = ''
      if (mode === 'git' && !gitLoaded) reloadGit()
      else loadSelectedDiff(true)
      tui.requestRender()
      return
    }

    if (data === 'v') {
      const idx = LAYOUT_CYCLE.indexOf(layoutMode)
      layoutMode = LAYOUT_CYCLE[(idx + 1) % LAYOUT_CYCLE.length]!
      diffScroll = 0
      invalidateDiffCache()
      statusNotice = `Diff layout: ${layoutMode}`
      tui.requestRender()
      return
    }

    if (matchesKey(data, 'enter') || data === ' ') {
      if (getSelectedItem()) {
        focusedDiff = !focusedDiff
        tui.requestRender()
      }
      return
    }

    if (data === '/' && !focusedDiff) {
      filterActive = true
      statusNotice = ''
      tui.requestRender()
      return
    }

    if (data === 'e') {
      void openSelectedInEditor()
      return
    }

    if (data === 'y') {
      copySelectedPath()
      return
    }

    if (data === 'R') {
      triggerReset()
      return
    }

    if (data === 'r') {
      refreshAll()
      statusNotice = 'Refreshed'
      tui.requestRender()
      return
    }

    const pageStep = Math.max(4, Math.floor((lastLayout.diffEndY - lastLayout.diffStartY) / 2))
    if (data === '\x04' || matchesKey(data, 'pageDown')) {
      scrollDiffBy(pageStep)
      return
    }
    if (data === '\x15' || matchesKey(data, 'pageUp')) {
      scrollDiffBy(-pageStep)
      return
    }
    if (data === 'J') {
      scrollDiffBy(3)
      return
    }
    if (data === 'K') {
      scrollDiffBy(-3)
      return
    }

    if (matchesKey(data, 'down') || data === 'j') {
      if (focusedDiff) scrollDiffBy(1)
      else {
        selectByIndex(selectedIndex + 1)
        tui.requestRender()
      }
      return
    }
    if (matchesKey(data, 'up') || data === 'k') {
      if (focusedDiff) scrollDiffBy(-1)
      else {
        selectByIndex(selectedIndex - 1)
        tui.requestRender()
      }
      return
    }
    if (data === 'g') {
      if (focusedDiff) {
        diffScroll = 0
        tui.requestRender()
      }
      else {
        selectByIndex(0)
        tui.requestRender()
      }
      return
    }
    if (data === 'G') {
      if (focusedDiff) {
        diffScroll = renderedDiffLines.length
        tui.requestRender()
      }
      else {
        selectByIndex(getVisibleItems().length - 1)
        tui.requestRender()
      }
    }
  }

  const handleMouse = (event: TuiMouseEvent) => {
    if (event.type === 'wheel') {
      const delta = event.wheelDelta ?? 0
      if (!delta) return undefined
      if (!focusedDiff && event.y >= lastLayout.listStartY && event.y < lastLayout.listEndY) {
        selectByIndex(selectedIndex + (delta > 0 ? 1 : -1))
        tui.requestRender()
        return { handled: true, render: true }
      }
      scrollDiffBy(delta * 3)
      return { handled: true, render: true }
    }

    if (event.type === 'click' && event.button === 'left' && !focusedDiff) {
      const items = getVisibleItems()
      if (event.y >= lastLayout.listStartY && event.y < lastLayout.listEndY && items.length > 0) {
        const clickedIndex = lastLayout.visibleStartIndex + (event.y - lastLayout.listStartY)
        if (clickedIndex >= 0 && clickedIndex < items.length) {
          if (clickedIndex === selectedIndex) {
            focusedDiff = true
          }
          else {
            selectByIndex(clickedIndex)
          }
          tui.requestRender()
          return { handled: true, render: true }
        }
      }
    }
    return undefined
  }

  return {
    render,
    invalidate: () => {
      invalidateDiffCache()
      topBorder.invalidate()
      bottomBorder.invalidate()
    },
    handleInput,
    handleMouse,
  }
}

async function launchFileInEditor(
  editor: string,
  editorArgs: readonly string[],
  filePath: string,
  cwd: string,
): Promise<number | NodeJS.Signals | null> {
  const runOnce = (spec: ReturnType<typeof buildExternalEditorSpawnSpec>) =>
    new Promise<{ exit: number | NodeJS.Signals | null; errorCode?: string }>((resolve) => {
      let settled = false
      const finish = (val: { exit: number | NodeJS.Signals | null; errorCode?: string }) => {
        if (settled) return
        settled = true
        resolve(val)
      }
      const child = spawn(spec.command, spec.args, {
        cwd,
        stdio: 'inherit',
        shell: false,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      })
      child.on('error', (err: NodeJS.ErrnoException) => finish({ exit: null, errorCode: err.code }))
      child.on('close', (code, signal) => finish({ exit: code ?? signal }))
    })

  const spec = buildExternalEditorSpawnSpec(editor, editorArgs, filePath)
  let result = await runOnce(spec)
  if (
    result.exit === null
    && result.errorCode === 'ENOENT'
    && process.platform === 'win32'
    && !spec.windowsVerbatimArguments
    && !/\.(?:exe|com)$/i.test(editor)
  ) {
    result = await runOnce(buildCmdWrapperSpawnSpec(editor, editorArgs, filePath))
  }
  return result.exit
}

function formatStatusBadge(status: ChangeFileStatus, theme: Theme): string {
  if (status === 'added') return theme.fg('success', theme.bold('A'))
  if (status === 'deleted') return theme.fg('error', theme.bold('D'))
  if (status === 'renamed') return theme.fg('accent', theme.bold('R'))
  return theme.fg('warning', theme.bold('M'))
}

function renderFileIcon(filePath: string, theme: Theme): string {
  const icon = toolIcon('edit', filePath) ?? toolIcon('tool')
  return icon ? paintToolIcon(theme, icon) : ''
}

export interface ChangesViewerOptions {
  config: ChangesConfig
  cwd: string
  projectTrusted?: boolean
  getHeadAtStart?: () => string | undefined
  initialHead?: string
  externalEditorCommand?: string
  loadTurnChanges: () => ChangeItem[]
  loadSessionChanges: () => ChangeItem[]
  loadGitChanges: () => Promise<GitChangesResult>
  readCurrentHead?: () => Promise<string | undefined>
  resetSessionBaseline: (newHead?: string) => void
}

interface ViewerLayout {
  listStartY: number
  listEndY: number
  diffStartY: number
  diffEndY: number
  visibleStartIndex: number
}
