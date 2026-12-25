/**
 * Pi TUI 组件原型桥接与三层交互控制器
 *
 * 通过只 patch 一次原型的全局单槽位桥接：
 * - 完全不介入 registerToolRenderer 链，100% 兼容 tool-icons、diff-highlight 与第三方扩展
 * - 支持工具组三层展开（汇总 ↔ 清单 ↔ 原生完整卡片）与纯工具步骤思考吸收
 * - 支持独立思考过程原地折叠（流式思考中实时显示，结束/正文出现后自动折为 1 行可点击）
 * - 支持 /reload 热替换 controller，异常时静默回退 Pi 原生渲染
 */
import type { AssistantMessage } from '@earendil-works/pi-ai'
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  type Theme,
  ToolExecutionComponent,
} from '@earendil-works/pi-coding-agent'
import {
  type Component,
  Markdown,
  type MarkdownTheme,
  MouseRegion,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import type { ToolGroupConfig } from './config'
import {
  type ComponentSnapshotHint,
  type DerivedGroups,
  type ExtractedThinkingRun,
  extractThinkingRuns,
  extractToolCalls,
  hasVisibleAssistantText,
  type ToolGroup,
  type ToolGroupMember,
} from './grouping'
import {
  formatDrawerBottomPad,
  formatErrorPreviewRow,
  formatGroupHeader,
  formatMemberRow,
  formatThinkingRow,
  isSingleToolGroup,
} from './summary'
import { isArr, isFn, isNum, isStr } from '../../lib/is'

const BRIDGE_KEY = Symbol.for('@jl-org/pi-exts/tool-group/bridge-v2')
const OSC133_ZONE_START = '\x1b]133;A\x07'
const OSC133_ZONE_END = '\x1b]133;B\x07'
const OSC133_ZONE_FINAL = '\x1b]133;C\x07'

/** 安装全局原型桥接（幂等）并绑定当前活跃控制器；返回卸载函数 */
export function attachToolGroupBridge(controller: ToolGroupController): () => void {
  const bridge = ensureBridge()
  bridge.controller = controller
  return () => {
    if (bridge.controller === controller) {
      bridge.controller = undefined
    }
  }
}

/** 创建管理分组与思考折叠 UI 状态、组件注册表与三层渲染的控制器 */
export function createToolGroupController(options: ControllerOptions): ToolGroupController {
  const uiStates = new Map<string, GroupUiState>()
  const components = new Map<string, ToolExecutionInternal>()
  // 跨 resetUiState 保留已见过的组件实例，用于区分「新建组件初始化同步 toolOutputExpanded」与「用户手动按 Ctrl+O」
  const seenComponents = new WeakSet<ToolExecutionInternal>()
  const assistantComponents = new Set<AssistantMessageInternal>()
  const lastHitRegions = new WeakMap<ToolExecutionInternal, HitRegion[]>()
  const lastAssistantHitRegions = new WeakMap<AssistantMessageInternal, AssistantHitRegion[]>()
  const standaloneThinkingOverrides = new WeakMap<AssistantMessageInternal, Map<number, boolean>>()
  const thinkingMarkdownCache = new Map<string, ThinkingMarkdownEntry>()
  const standaloneMarkdownCache = new WeakMap<AssistantMessageInternal, Map<number, ThinkingMarkdownEntry>>()

  let inMemberMouseDispatch = false
  let inInternalSetExpanded = false
  let latestUi: TUI | undefined

  const getUiState = (groupId: string): GroupUiState => {
    let state = uiStates.get(groupId)
    if (!state) {
      state = { expandedMembers: new Set(), expandedThinking: new Set() }
      uiStates.set(groupId, state)
    }
    return state
  }

  const registerComponent = (component: ToolExecutionInternal) => {
    seenComponents.add(component)
    const id = component.toolCallId
    if (isStr(id) && id) {
      components.set(id, component)
    }
    if (component.ui) {
      latestUi = component.ui
    }
  }

  const resetMemberNativeExpanded = (memberId: string) => {
    const comp = components.get(memberId)
    if (!comp || !comp.expanded || !isFn(comp.setExpanded)) return
    inInternalSetExpanded = true
    try {
      comp.setExpanded(false)
    }
    finally {
      inInternalSetExpanded = false
    }
  }

  const runInternalSetExpanded = (fn: () => void) => {
    inInternalSetExpanded = true
    try {
      fn()
    }
    finally {
      inInternalSetExpanded = false
    }
  }

  const notifyMutation = (component: ToolExecutionInternal) => {
    registerComponent(component)
    options.onComponentMutated?.()
  }

  const requestRender = () => {
    latestUi?.requestRender()
    options.requestRender?.()
  }

  const isGroupExpanded = (group: ToolGroup, state: GroupUiState, isActiveGroup = false): boolean => {
    if (state.expanded !== undefined) return state.expanded
    if (group.hasRunning || isActiveGroup) return options.config.runningBehavior === 'expand-group'
    return !options.config.defaultCollapsed
  }

  /**
   * 选出当前唯一应自动展开预览的工具成员（受 Pi 原生高度上限约束）：
   * - 有运行中条目时，只展开最后一个正在运行的工具（并行多工具不叠多张卡片）
   * - 无运行中条目但该组仍是当前回合尾部活跃组时，保留最后一个工具展开，避免连续工具间隙反复折起闪动
   */
  const pickAutoExpandedMember = (group: ToolGroup, isActiveGroup: boolean): ToolGroupMember | undefined => {
    if (options.config.runningBehavior !== 'show-running') return undefined
    if (!group.hasRunning && !isActiveGroup) return undefined
    for (let i = group.members.length - 1; i >= 0; i--) {
      if (group.members[i]!.status === 'running') return group.members[i]
    }
    return isActiveGroup ? group.members.at(-1) : undefined
  }

  const isStandaloneThinkingExpanded = (component: AssistantMessageInternal, run: ExtractedThinkingRun): boolean => {
    const override = standaloneThinkingOverrides.get(component)?.get(run.runIndex)
    if (override !== undefined) return override
    const streamingThisRun = Boolean(component.isStreaming) && run.isTrailing
    if (streamingThisRun) return options.config.thinkingRunningBehavior === 'show'
    return false
  }

  const setStandaloneThinkingOverride = (component: AssistantMessageInternal, runIndex: number, expanded: boolean) => {
    let map = standaloneThinkingOverrides.get(component)
    if (!map) {
      map = new Map()
      standaloneThinkingOverrides.set(component, map)
    }
    map.set(runIndex, expanded)
  }

  const collectComponentHints = (): Map<string, ComponentSnapshotHint> => {
    const hints = new Map<string, ComponentSnapshotHint>()
    for (const [id, comp] of components) {
      hints.set(id, {
        args: comp.args,
        isPartial: Boolean(comp.isPartial),
        result: comp.result,
      })
    }
    return hints
  }

  const renderMemberNative = (
    member: ToolGroupMember,
    width: number,
    origRender: ToolRenderFn,
    trimLeadingBlank: boolean,
  ): { lines: readonly string[]; component?: ToolExecutionInternal; yOffset: number } => {
    const comp = components.get(member.id)
    if (!comp) return { lines: [], yOffset: 0 }
    const raw = origRender.call(comp, width)
    if (trimLeadingBlank && raw.length > 0 && raw[0] === '') {
      return { lines: raw.slice(1), component: comp, yOffset: 1 }
    }
    return { lines: raw, component: comp, yOffset: 0 }
  }

  const getCachedThinkingMarkdown = (
    cache: Map<string | number, ThinkingMarkdownEntry>,
    key: string | number,
    text: string,
    theme: Theme,
    markdownTheme: MarkdownTheme,
    paddingX: number,
  ): Markdown => {
    const existing = cache.get(key)
    if (existing && existing.paddingX === paddingX && existing.theme === theme && existing.markdownTheme === markdownTheme) {
      if (existing.text !== text) {
        existing.markdown.setText(text)
        existing.text = text
      }
      return existing.markdown
    }
    const markdown = new Markdown(text, paddingX, 0, markdownTheme, {
      color: (value) => theme.fg('thinkingText', value),
      italic: true,
    })
    cache.set(key, { text, paddingX, theme, markdownTheme, markdown })
    return markdown
  }

  const isMemberRenderedByHead = (
    group: ToolGroup,
    member: ToolGroupMember,
    state: GroupUiState,
    isActiveGroup: boolean,
  ): boolean => {
    const expanded = isGroupExpanded(group, state, isActiveGroup)
    if (expanded) return state.expandedMembers.has(member.id)
    if (state.expanded !== undefined) return false
    return pickAutoExpandedMember(group, isActiveGroup)?.id === member.id
  }

  const renderTool: ToolGroupController['renderTool'] = (component, width, origRender) => {
    registerComponent(component)
    const id = component.toolCallId
    if (!id) return origRender.call(component, width)

    const derived = options.getDerivedGroups()
    const ref = derived.callToGroup.get(id)
    if (!ref) {
      lastHitRegions.delete(component)
      return origRender.call(component, width)
    }

    const { group, member, isHead } = ref
    const state = getUiState(group.id)
    const isActiveGroup = derived.activeGroupId === group.id

    if (!isHead) {
      // 已被 head 折叠隐藏的非首个成员：若带图片且未在 head 渲染，仅保留图片不吞图
      if (!isMemberRenderedByHead(group, member, state, isActiveGroup) && component.imageComponents?.length) {
        return renderImagesOnly(component, width)
      }
      return []
    }

    const theme = options.getTheme()
    if (!theme) return origRender.call(component, width)

    const cwd = component.cwd || options.getCwd()
    const expanded = isGroupExpanded(group, state, isActiveGroup)
    const now = options.now ? options.now() : Date.now()
    const singleTool = isSingleToolGroup(group, options.config)
    const autoMember = !expanded && state.expanded === undefined
      ? pickAutoExpandedMember(group, isActiveGroup)
      : undefined

    // 单条纯工具处于活跃态（运行中或本回合尚未出现后续正文/结束）直接显示原生卡片，回合结束或出正文后自动折成折叠条
    if (singleTool && autoMember) {
      lastHitRegions.delete(component)
      return origRender.call(component, width)
    }

    const lines: string[] = ['']
    const regions: HitRegion[] = []

    const errorPreviewMembers = !expanded && options.config.keepErrorsVisible && !singleTool
      ? group.members.filter((item) => item.status === 'error' && item.id !== autoMember?.id)
      : []
    const errorFlushUnderHeader = errorPreviewMembers.length > 0 && !autoMember

    const headerY = lines.length
    appendLines(
      lines,
      formatGroupHeader(
        group,
        expanded,
        theme,
        options.config,
        cwd,
        width,
        now,
        errorFlushUnderHeader ? { paddingBottom: 0 } : undefined,
      ),
    )
    regions.push({ kind: 'group-header', startY: headerY, endY: lines.length, groupId: group.id })

    if (!expanded) {
      const renderedIds = new Set<string>()

      if (autoMember) {
        renderedIds.add(autoMember.id)
        const native = renderMemberNative(autoMember, width, origRender, false)
        if (native.component && native.lines.length > 0) {
          const startY = lines.length
          appendLines(lines, native.lines)
          regions.push({
            kind: 'native-member',
            startY,
            endY: lines.length,
            memberId: autoMember.id,
            component: native.component,
            yOffset: native.yOffset,
          })
        }
        else {
          const rowY = lines.length
          lines.push(formatMemberRow(autoMember, false, theme, options.config, cwd, width, now))
          regions.push({ kind: 'member-row', startY: rowY, endY: rowY + 1, groupId: group.id, memberId: autoMember.id })
        }
      }

      // 单条工具本身已在标题栏标红并显示错误摘要，不再重复追加第二行错误预览
      let lastErrorRegion: Extract<HitRegion, { kind: 'error-preview' }> | undefined
      for (const item of errorPreviewMembers) {
        if (renderedIds.has(item.id)) continue
        const errY = lines.length
        lines.push(formatErrorPreviewRow(item, theme, options.config, cwd, width))
        lastErrorRegion = { kind: 'error-preview', startY: errY, endY: errY + 1, groupId: group.id, memberId: item.id }
        regions.push(lastErrorRegion)
      }
      if (lastErrorRegion) {
        appendLines(lines, formatDrawerBottomPad('error', theme, options.config, width))
        lastErrorRegion.endY = lines.length
      }
      // head 自身结果带图片且此刻未通过原生卡片渲染时，保留图片不吞图
      if (!renderedIds.has(member.id) && component.imageComponents?.length) {
        appendLines(lines, renderImagesOnly(component, width))
      }
    }
    else if (singleTool) {
      // 单条纯工具点开直接呈现原生完整卡片（省去无意义的 1 行重复清单），再点顶部标题条收起
      const onlyMember = group.members[0]!
      const native = renderMemberNative(onlyMember, width, origRender, true)
      if (native.component && native.lines.length > 0) {
        const startY = lines.length
        appendLines(lines, native.lines)
        regions.push({
          kind: 'native-member',
          startY,
          endY: lines.length,
          memberId: onlyMember.id,
          component: native.component,
          yOffset: native.yOffset,
        })
      }
    }
    else {
      const mdTheme = safeGetMarkdownTheme()
      const itemsToRender = options.config.foldThinking
        ? group.items
        : group.members.map((item) => ({ kind: 'tool' as const, member: item }))
      let lastRowCompact = false

      for (const item of itemsToRender) {
        if (item.kind === 'thinking') {
          const thinkingOpen = state.expandedThinking.has(item.thinking.id)
          const rowY = lines.length
          appendLines(
            lines,
            formatThinkingRow(
              item.thinking,
              { expanded: thinkingOpen, variant: 'in-group', showPreviewWhenExpanded: false },
              theme,
              options.config,
              width,
            ),
          )
          if (thinkingOpen) {
            const md = getCachedThinkingMarkdown(
              thinkingMarkdownCache as Map<string | number, ThinkingMarkdownEntry>,
              item.thinking.id,
              item.thinking.text,
              theme,
              mdTheme,
              5,
            )
            appendLines(lines, md.render(width))
            lastRowCompact = false
          }
          else {
            lastRowCompact = true
          }
          // 标题行与展开后的思考正文统一命中 toggle（仅拦截左键 click，press/拖拽选字照常透传）
          regions.push({
            kind: 'thinking-row',
            startY: rowY,
            endY: lines.length,
            groupId: group.id,
            thinkingId: item.thinking.id,
          })
          continue
        }

        const toolMember = item.member
        const memberOpen = state.expandedMembers.has(toolMember.id)
        const rowY = lines.length
        lines.push(formatMemberRow(toolMember, memberOpen, theme, options.config, cwd, width, now))
        regions.push({ kind: 'member-row', startY: rowY, endY: rowY + 1, groupId: group.id, memberId: toolMember.id })

        if (memberOpen) {
          const native = renderMemberNative(toolMember, width, origRender, true)
          if (native.component && native.lines.length > 0) {
            const startY = lines.length
            appendLines(lines, native.lines)
            regions.push({
              kind: 'native-member',
              startY,
              endY: lines.length,
              memberId: toolMember.id,
              component: native.component,
              yOffset: native.yOffset,
            })
            lastRowCompact = false
          }
          else {
            lastRowCompact = true
          }
        }
        else {
          lastRowCompact = true
        }
      }
      if (lastRowCompact) {
        appendLines(lines, formatDrawerBottomPad('list', theme, options.config, width))
      }
      // 第 2 层展开态下，head 若未开第 3 层但结果带图片，保留图片不吞图
      if (!state.expandedMembers.has(member.id) && component.imageComponents?.length) {
        appendLines(lines, renderImagesOnly(component, width))
      }
    }

    lastHitRegions.set(component, regions)
    return lines
  }

  const handleToolMouse: ToolGroupController['handleToolMouse'] = (component, event, origHandleMouse, origSetExpanded) => {
    registerComponent(component)
    const id = component.toolCallId
    if (!id) return origHandleMouse.call(component, event)

    const derived = options.getDerivedGroups()
    const ref = derived.callToGroup.get(id)
    if (!ref) return origHandleMouse.call(component, event)
    if (!ref.isHead) return undefined

    const regions = lastHitRegions.get(component)
    if (!regions?.length) {
      // 单条工具运行中直通原生卡片时，点击卡片仅切换原生预览/全量，不劫持分组自动折叠态
      inMemberMouseDispatch = true
      try {
        return origHandleMouse.call(component, event)
      }
      finally {
        inMemberMouseDispatch = false
      }
    }

    const region = regions.find((item) => event.y >= item.startY && event.y < item.endY)
    if (!region) return undefined

    if (region.kind === 'native-member') {
      const localY = (event.y - region.startY) + region.yOffset
      const localHeight = (region.endY - region.startY) + region.yOffset
      const mapped: TuiMouseEvent = { ...event, y: localY, height: localHeight }

      inMemberMouseDispatch = true
      try {
        const result = origHandleMouse.call(region.component, mapped)
        if (result?.handled) requestRender()
        return result
      }
      finally {
        inMemberMouseDispatch = false
      }
    }

    // 仅处理左键单击，press 与拖拽选字完全透传给 Pi 全屏选区
    if (event.type !== 'click' || event.button !== 'left') return undefined

    const state = getUiState(region.groupId)
    if (region.kind === 'group-header') {
      const currentlyExpanded = isGroupExpanded(ref.group, state, derived.activeGroupId === ref.group.id)
      state.expanded = !currentlyExpanded
      if (!state.expanded) {
        state.expandedMembers.clear()
        state.expandedThinking.clear()
        for (const item of ref.group.members) resetMemberNativeExpanded(item.id)
      }
      else if (isSingleToolGroup(ref.group, options.config)) {
        maybeExpandNativeMember(ref.group.members[0]!.id, origSetExpanded)
      }
      requestRender()
      return { handled: true, render: true }
    }

    if (region.kind === 'error-preview') {
      state.expanded = true
      state.expandedMembers.add(region.memberId)
      maybeExpandNativeMember(region.memberId, origSetExpanded)
      requestRender()
      return { handled: true, render: true }
    }

    if (region.kind === 'thinking-row') {
      if (state.expandedThinking.has(region.thinkingId)) {
        state.expandedThinking.delete(region.thinkingId)
      }
      else {
        state.expandedThinking.add(region.thinkingId)
      }
      requestRender()
      return { handled: true, render: true }
    }

    if (region.kind === 'member-row') {
      if (state.expandedMembers.has(region.memberId)) {
        state.expandedMembers.delete(region.memberId)
        resetMemberNativeExpanded(region.memberId)
      }
      else {
        state.expandedMembers.add(region.memberId)
        maybeExpandNativeMember(region.memberId, origSetExpanded)
      }
      requestRender()
      return { handled: true, render: true }
    }

    return undefined
  }

  const maybeExpandNativeMember = (memberId: string, origSetExpanded: ToolSetExpandedFn) => {
    if (!options.config.expandNativeOnMemberOpen) return
    const comp = components.get(memberId)
    if (!comp || comp.expanded) return
    inInternalSetExpanded = true
    try {
      origSetExpanded.call(comp, true)
    }
    finally {
      inInternalSetExpanded = false
    }
  }

  const handleSetExpanded: ToolGroupController['handleSetExpanded'] = (component, expanded, origSetExpanded) => {
    const isInitialAttach = !seenComponents.has(component)
    const prevExpanded = Boolean(component.expanded)
    registerComponent(component)

    // Pi 新建 ToolExecutionComponent 后会立刻同步全局 toolOutputExpanded；
    // 若先前按过 Ctrl+O（toolOutputExpanded=true），新建工具仍遵循默认折叠与原生预览高度上限，避免 codemode 直接倾倒全量结果
    if (isInitialAttach && expanded && options.config.defaultCollapsed && !options.config.expandNativeOnMemberOpen) {
      origSetExpanded.call(component, false)
      return
    }

    origSetExpanded.call(component, expanded)

    // 卡片内部点击、内部同步，或新建组件初始化调用均不覆写组展开态
    if (inMemberMouseDispatch || inInternalSetExpanded || isInitialAttach || prevExpanded === expanded) return

    const id = component.toolCallId
    if (!id) return
    const ref = options.getDerivedGroups().callToGroup.get(id)
    if (!ref || !ref.isHead) return

    const state = getUiState(ref.group.id)
    if (expanded) {
      state.expanded = true
      for (const member of ref.group.members) state.expandedMembers.add(member.id)
    }
    else {
      state.expanded = false
      state.expandedMembers.clear()
      state.expandedThinking.clear()
    }
  }

  const shouldAbsorbAssistantThinking = (component: AssistantMessageInternal, message: AssistantMessage): boolean => {
    if (!options.config.absorbThinking) return false
    if (hasVisibleAssistantText(message) || message.stopReason === 'length') return false

    const calls = extractToolCalls(message)
    if (calls.length === 0) return false

    const derived = options.getDerivedGroups()
    if (!derived.absorbedThinkingCallIds.has(calls[0]!.id)) return false

    // 开启 foldThinking 时，纯工具步骤里的思考已被完整吸收进工具组（可从第 2/3 层查看），
    // 因此无论 Pi 全局 hideThinkingBlock 是开是关都不在组外重复铺开
    if (options.config.foldThinking) return true

    // 未开启 foldThinking 时，只吸收已被 Pi 隐藏的 "Thinking..." 占位行
    if (!component.hideThinkingBlock) return false
    if (component.thinkingVisibilityOverrides) {
      for (const hidden of component.thinkingVisibilityOverrides.values()) {
        if (hidden === false) return false
      }
    }
    return true
  }

  const renderAssistant: ToolGroupController['renderAssistant'] = (component, width, origRender) => {
    const message = component.lastMessage
    if (!message) {
      lastAssistantHitRegions.delete(component)
      return origRender.call(component, width)
    }

    if (shouldAbsorbAssistantThinking(component, message)) {
      lastAssistantHitRegions.delete(component)
      return []
    }

    if (!options.config.foldThinking) {
      lastAssistantHitRegions.delete(component)
      return origRender.call(component, width)
    }

    const thinkingRuns = extractThinkingRuns(message)
    if (thinkingRuns.length === 0) {
      lastAssistantHitRegions.delete(component)
      return origRender.call(component, width)
    }

    const theme = options.getTheme()
    const contentChildren = component.contentContainer?.children
    if (!theme || !isArr(contentChildren)) {
      lastAssistantHitRegions.delete(component)
      return origRender.call(component, width)
    }

    assistantComponents.add(component)
    const outputPad = isNum(component.outputPad) ? component.outputPad : 1
    const mdTheme = component.markdownTheme ?? safeGetMarkdownTheme()
    const lines: string[] = []
    const regions: AssistantHitRegion[] = []

    let compMdCache = standaloneMarkdownCache.get(component)
    if (!compMdCache) {
      compMdCache = new Map()
      standaloneMarkdownCache.set(component, compMdCache)
    }

    // 极端情况：用户把 Pi 的 hideThinkingBlock=true 且 hiddenThinkingLabel="" 时，
    // Pi 不会往 contentContainer 塞 MouseRegion；此时补上思考折叠条保证可查看
    const hasThinkingRegions = contentChildren.some((child) => child instanceof MouseRegion)
    if (!hasThinkingRegions) {
      for (const run of thinkingRuns) {
        lines.push('')
        renderStandaloneThinking(run, component, theme, mdTheme, outputPad, width, lines, regions, compMdCache)
      }
    }

    let thinkingSlot = 0
    for (const child of contentChildren) {
      if (hasThinkingRegions && child instanceof MouseRegion && thinkingSlot < thinkingRuns.length) {
        const run = thinkingRuns[thinkingSlot++]!
        // Pi 原生 AssistantMessageComponent 仅在 thinking 后插 Spacer，text 后紧跟 thinking 时缺少上间距
        if (lines.length > 0 && lines.at(-1) !== '') {
          lines.push('')
        }
        renderStandaloneThinking(run, component, theme, mdTheme, outputPad, width, lines, regions, compMdCache)
        continue
      }

      const startY = lines.length
      appendLines(lines, child.render(width))
      if (lines.length > startY) {
        regions.push({ kind: 'native-child', startY, endY: lines.length, child })
      }
    }

    lastAssistantHitRegions.set(component, regions)

    if (!component.hasToolCalls && lines.length > 0) {
      lines[0] = OSC133_ZONE_START + lines[0]
      lines[lines.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + lines[lines.length - 1]
    }
    return lines
  }

  const renderStandaloneThinking = (
    run: ExtractedThinkingRun,
    component: AssistantMessageInternal,
    theme: Theme,
    mdTheme: MarkdownTheme,
    outputPad: number,
    width: number,
    lines: string[],
    regions: AssistantHitRegion[],
    cache: Map<number, ThinkingMarkdownEntry>,
  ) => {
    const expanded = isStandaloneThinkingExpanded(component, run)
    const streamingThisRun = Boolean(component.isStreaming) && run.isTrailing
    const headerY = lines.length
    appendLines(
      lines,
      formatThinkingRow(
        run,
        { expanded, streaming: streamingThisRun, variant: 'standalone', showPreviewWhenExpanded: false },
        theme,
        options.config,
        width,
      ),
    )
    if (expanded) {
      const md = getCachedThinkingMarkdown(
        cache as Map<string | number, ThinkingMarkdownEntry>,
        run.runIndex,
        run.text,
        theme,
        mdTheme,
        outputPad + 2,
      )
      appendLines(lines, md.render(width))
    }
    // 标题条与展开后的思考正文都可点击切换收起（不拦截 press，保留拖拽选字）
    regions.push({ kind: 'thinking-toggle', startY: headerY, endY: lines.length, runIndex: run.runIndex })
  }

  const handleAssistantMouse: ToolGroupController['handleAssistantMouse'] = (component, event, origHandleMouse) => {
    const regions = lastAssistantHitRegions.get(component)
    if (!regions?.length) return origHandleMouse.call(component, event)

    const region = regions.find((item) => event.y >= item.startY && event.y < item.endY)
    if (!region) return undefined

    if (region.kind === 'native-child') {
      if (!region.child.handleMouse) return undefined
      return region.child.handleMouse({
        ...event,
        y: event.y - region.startY,
        height: region.endY - region.startY,
      })
    }

    if (event.type !== 'click' || event.button !== 'left') return undefined

    const runs = component.lastMessage ? extractThinkingRuns(component.lastMessage) : []
    const run = runs.find((item) => item.runIndex === region.runIndex)
    if (!run) return undefined

    const currentlyExpanded = isStandaloneThinkingExpanded(component, run)
    setStandaloneThinkingOverride(component, run.runIndex, !currentlyExpanded)
    requestRender()
    return { handled: true, render: true }
  }

  const handleSetHideThinkingBlock: ToolGroupController['handleSetHideThinkingBlock'] = (component, hide, origSetHide) => {
    const prevHide = Boolean(component.hideThinkingBlock)
    origSetHide.call(component, hide)
    if (!options.config.foldThinking || prevHide === hide) return

    const message = component.lastMessage
    if (!message) return
    const runs = extractThinkingRuns(message)
    for (const run of runs) {
      setStandaloneThinkingOverride(component, run.runIndex, !hide)
    }
  }

  const setAllGroupsExpanded = (mode: 'expand' | 'collapse' | 'toggle'): { changed: number; total: number; expanded: boolean } => {
    const derived = options.getDerivedGroups()
    const groups = derived.groups
    const anyCollapsed = groups.some((group) => !isGroupExpanded(group, getUiState(group.id), derived.activeGroupId === group.id))
    const targetExpanded = mode === 'toggle' ? anyCollapsed : mode === 'expand'

    let changed = 0
    for (const group of groups) {
      const state = getUiState(group.id)
      const current = isGroupExpanded(group, state, derived.activeGroupId === group.id)
      if (targetExpanded) {
        if (!current) changed++
        state.expanded = true
      }
      else {
        if (current || state.expandedMembers.size > 0 || state.expandedThinking.size > 0) changed++
        state.expanded = false
        state.expandedMembers.clear()
        state.expandedThinking.clear()
        for (const item of group.members) resetMemberNativeExpanded(item.id)
      }
    }

    // 一键 collapse 时同步收起手动展开的独立思考块
    if (!targetExpanded && mode === 'collapse') {
      setAllThinkingExpanded('collapse')
    }

    if (changed > 0) requestRender()
    return { changed, total: groups.length, expanded: targetExpanded }
  }

  const setAllThinkingExpanded = (mode: 'expand' | 'collapse' | 'toggle'): { changed: number; total: number; expanded: boolean } => {
    const targets: Array<{ component: AssistantMessageInternal; run: ExtractedThinkingRun }> = []
    for (const component of assistantComponents) {
      const message = component.lastMessage
      if (!message || shouldAbsorbAssistantThinking(component, message)) continue
      for (const run of extractThinkingRuns(message)) {
        targets.push({ component, run })
      }
    }

    const anyCollapsed = targets.some(({ component, run }) => !isStandaloneThinkingExpanded(component, run))
    const targetExpanded = mode === 'toggle' ? anyCollapsed : mode === 'expand'

    let changed = 0
    for (const { component, run } of targets) {
      const current = isStandaloneThinkingExpanded(component, run)
      if (current !== targetExpanded) changed++
      setStandaloneThinkingOverride(component, run.runIndex, targetExpanded)
    }

    // 同步组内思考条目
    for (const group of options.getDerivedGroups().groups) {
      const state = getUiState(group.id)
      for (const item of group.items) {
        if (item.kind !== 'thinking') continue
        if (targetExpanded) {
          if (!state.expandedThinking.has(item.thinking.id)) {
            state.expandedThinking.add(item.thinking.id)
            changed++
          }
        }
        else if (state.expandedThinking.delete(item.thinking.id)) {
          changed++
        }
      }
    }

    if (changed > 0) requestRender()
    return { changed, total: targets.length, expanded: targetExpanded }
  }

  const clearComponentRefs = () => {
    components.clear()
    assistantComponents.clear()
  }

  const resetUiState = () => {
    uiStates.clear()
    clearComponentRefs()
    thinkingMarkdownCache.clear()
  }

  return {
    registerComponent,
    notifyMutation,
    collectComponentHints,
    renderTool,
    handleToolMouse,
    handleSetExpanded,
    renderAssistant,
    handleAssistantMouse,
    handleSetHideThinkingBlock,
    setAllGroupsExpanded,
    setAllThinkingExpanded,
    resetMemberNativeExpanded,
    runInternalSetExpanded,
    clearComponentRefs,
    resetUiState,
    requestRender,
    getUiStateSnapshot() {
      return new Map(uiStates)
    },
  }
}

function safeGetMarkdownTheme(): MarkdownTheme {
  try {
    return getMarkdownTheme()
  }
  catch {
    const id = (text: string) => text
    return {
      heading: id,
      link: id,
      linkUrl: id,
      code: id,
      codeBlock: id,
      codeBlockBorder: id,
      quote: id,
      quoteBorder: id,
      hr: id,
      listBullet: id,
      bold: id,
      italic: id,
      strikethrough: id,
      underline: id,
    }
  }
}

function renderImagesOnly(component: ToolExecutionInternal, width: number): readonly string[] {
  const lines: string[] = []
  const images = component.imageComponents ?? []
  const spacers = component.imageSpacers ?? []
  for (let i = 0; i < images.length; i++) {
    const spacer = spacers[i]
    if (spacer) appendLines(lines, spacer.render(width))
    const image = images[i]
    if (image) appendLines(lines, image.render(width))
  }
  return lines
}

function appendLines(target: string[], source: readonly string[]) {
  // 避免大输出时用 push(...source) 触发参数上限
  for (const line of source) target.push(line)
}

function ensureBridge(): GlobalBridge {
  const globalStore = globalThis as Record<PropertyKey, unknown>
  const legacyBridge = globalStore[Symbol.for('@jl-org/pi-exts/tool-group/bridge-v1')] as GlobalBridge | undefined
  if (legacyBridge) legacyBridge.controller = undefined

  const existing = globalStore[BRIDGE_KEY] as GlobalBridge | undefined
  if (existing) return existing

  const toolProto = ToolExecutionComponent.prototype as unknown as ToolExecutionPrototype
  const assistantProto = AssistantMessageComponent.prototype as unknown as AssistantMessagePrototype

  const origToolRender = toolProto.render
  const origToolHandleMouse = toolProto.handleMouse
  const origToolSetExpanded = toolProto.setExpanded
  const origToolUpdateArgs = toolProto.updateArgs
  const origToolMarkExecutionStarted = toolProto.markExecutionStarted
  const origToolUpdateResult = toolProto.updateResult
  const origToolInvalidate = toolProto.invalidate
  const origAssistantRender = assistantProto.render
  const origAssistantHandleMouse = assistantProto.handleMouse
  const origAssistantSetHideThinking = assistantProto.setHideThinkingBlock

  const bridge: GlobalBridge = { controller: undefined }

  toolProto.render = function(this: ToolExecutionInternal, width: number) {
    const controller = bridge.controller
    if (!controller) return origToolRender.call(this, width)
    try {
      return controller.renderTool(this, width, origToolRender)
    }
    catch {
      return origToolRender.call(this, width)
    }
  }

  toolProto.handleMouse = function(this: ToolExecutionInternal, event: TuiMouseEvent) {
    const controller = bridge.controller
    if (!controller) return origToolHandleMouse.call(this, event)
    try {
      return controller.handleToolMouse(this, event, origToolHandleMouse, origToolSetExpanded)
    }
    catch {
      return origToolHandleMouse.call(this, event)
    }
  }

  toolProto.setExpanded = function(this: ToolExecutionInternal, expanded: boolean) {
    const controller = bridge.controller
    if (!controller) return origToolSetExpanded.call(this, expanded)
    try {
      controller.handleSetExpanded(this, expanded, origToolSetExpanded)
    }
    catch {
      origToolSetExpanded.call(this, expanded)
    }
  }

  toolProto.updateArgs = function(this: ToolExecutionInternal, args: unknown) {
    const result = origToolUpdateArgs.call(this, args)
    bridge.controller?.notifyMutation(this)
    return result
  }

  toolProto.markExecutionStarted = function(this: ToolExecutionInternal) {
    const result = origToolMarkExecutionStarted.call(this)
    bridge.controller?.notifyMutation(this)
    return result
  }

  toolProto.updateResult = function(this: ToolExecutionInternal, result: ToolResultPayload, isPartial?: boolean) {
    const out = origToolUpdateResult.call(this, result, isPartial)
    bridge.controller?.notifyMutation(this)
    return out
  }

  toolProto.invalidate = function(this: ToolExecutionInternal) {
    bridge.controller?.registerComponent(this)
    return origToolInvalidate.call(this)
  }

  assistantProto.render = function(this: AssistantMessageInternal, width: number) {
    const controller = bridge.controller
    if (!controller) return origAssistantRender.call(this, width)
    try {
      return controller.renderAssistant(this, width, origAssistantRender)
    }
    catch {
      return origAssistantRender.call(this, width)
    }
  }

  assistantProto.handleMouse = function(this: AssistantMessageInternal, event: TuiMouseEvent) {
    const controller = bridge.controller
    if (!controller) return origAssistantHandleMouse.call(this, event)
    try {
      return controller.handleAssistantMouse(this, event, origAssistantHandleMouse)
    }
    catch {
      return origAssistantHandleMouse.call(this, event)
    }
  }

  assistantProto.setHideThinkingBlock = function(this: AssistantMessageInternal, hide: boolean) {
    const controller = bridge.controller
    if (!controller) return origAssistantSetHideThinking.call(this, hide)
    try {
      controller.handleSetHideThinkingBlock(this, hide, origAssistantSetHideThinking)
    }
    catch {
      origAssistantSetHideThinking.call(this, hide)
    }
  }

  globalStore[BRIDGE_KEY] = bridge
  return bridge
}

type ToolRenderFn = (this: ToolExecutionInternal, width: number) => readonly string[]
type ToolHandleMouseFn = (this: ToolExecutionInternal, event: TuiMouseEvent) => TuiMouseEventResult | undefined
type ToolSetExpandedFn = (this: ToolExecutionInternal, expanded: boolean) => void
type AssistantRenderFn = (this: AssistantMessageInternal, width: number) => readonly string[]
type AssistantHandleMouseFn = (this: AssistantMessageInternal, event: TuiMouseEvent) => TuiMouseEventResult | undefined
type AssistantSetHideThinkingFn = (this: AssistantMessageInternal, hide: boolean) => void

interface ToolResultPayload {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
  details?: unknown
  isError?: boolean
  durationMs?: number
}

interface ToolExecutionInternal {
  toolName?: string
  toolCallId?: string
  args?: unknown
  expanded?: boolean
  setExpanded?: (expanded: boolean) => void
  isPartial?: boolean
  result?: ToolResultPayload
  ui?: TUI
  cwd?: string
  imageComponents?: Component[]
  imageSpacers?: Component[]
}

interface ToolExecutionPrototype {
  render: ToolRenderFn
  handleMouse: ToolHandleMouseFn
  setExpanded: ToolSetExpandedFn
  updateArgs: (this: ToolExecutionInternal, args: unknown) => void
  markExecutionStarted: (this: ToolExecutionInternal) => void
  updateResult: (this: ToolExecutionInternal, result: ToolResultPayload, isPartial?: boolean) => void
  invalidate: (this: ToolExecutionInternal) => void
}

interface AssistantMessageInternal {
  lastMessage?: AssistantMessage
  isStreaming?: boolean
  hasToolCalls?: boolean
  hideThinkingBlock?: boolean
  outputPad?: number
  markdownTheme?: MarkdownTheme
  contentContainer?: { children: Component[] }
  thinkingVisibilityOverrides?: Map<number, boolean>
}

interface AssistantMessagePrototype {
  render: AssistantRenderFn
  handleMouse: AssistantHandleMouseFn
  setHideThinkingBlock: AssistantSetHideThinkingFn
}

interface ThinkingMarkdownEntry {
  text: string
  paddingX: number
  theme: Theme
  markdownTheme: MarkdownTheme
  markdown: Markdown
}

interface GlobalBridge {
  controller?: ToolGroupController
}

type HitRegion =
  | { kind: 'group-header'; startY: number; endY: number; groupId: string }
  | { kind: 'member-row'; startY: number; endY: number; groupId: string; memberId: string }
  | { kind: 'thinking-row'; startY: number; endY: number; groupId: string; thinkingId: string }
  | { kind: 'error-preview'; startY: number; endY: number; groupId: string; memberId: string }
  | { kind: 'native-member'; startY: number; endY: number; memberId: string; component: ToolExecutionInternal; yOffset: number }

type AssistantHitRegion =
  | { kind: 'thinking-toggle'; startY: number; endY: number; runIndex: number }
  | { kind: 'native-child'; startY: number; endY: number; child: Component }

export interface GroupUiState {
  expanded?: boolean
  expandedMembers: Set<string>
  expandedThinking: Set<string>
}

export interface ControllerOptions {
  config: ToolGroupConfig
  getDerivedGroups: () => DerivedGroups
  getTheme: () => Theme | undefined
  getCwd: () => string
  requestRender?: () => void
  onComponentMutated?: () => void
  now?: () => number
}

export interface ToolGroupController {
  registerComponent: (component: ToolExecutionInternal) => void
  notifyMutation: (component: ToolExecutionInternal) => void
  collectComponentHints: () => Map<string, ComponentSnapshotHint>
  renderTool: (component: ToolExecutionInternal, width: number, origRender: ToolRenderFn) => readonly string[]
  handleToolMouse: (
    component: ToolExecutionInternal,
    event: TuiMouseEvent,
    origHandleMouse: ToolHandleMouseFn,
    origSetExpanded: ToolSetExpandedFn,
  ) => TuiMouseEventResult | undefined
  handleSetExpanded: (component: ToolExecutionInternal, expanded: boolean, origSetExpanded: ToolSetExpandedFn) => void
  renderAssistant: (component: AssistantMessageInternal, width: number, origRender: AssistantRenderFn) => readonly string[]
  handleAssistantMouse: (
    component: AssistantMessageInternal,
    event: TuiMouseEvent,
    origHandleMouse: AssistantHandleMouseFn,
  ) => TuiMouseEventResult | undefined
  handleSetHideThinkingBlock: (
    component: AssistantMessageInternal,
    hide: boolean,
    origSetHide: AssistantSetHideThinkingFn,
  ) => void
  setAllGroupsExpanded: (mode: 'expand' | 'collapse' | 'toggle') => { changed: number; total: number; expanded: boolean }
  setAllThinkingExpanded: (mode: 'expand' | 'collapse' | 'toggle') => { changed: number; total: number; expanded: boolean }
  resetMemberNativeExpanded: (memberId: string) => void
  runInternalSetExpanded: (fn: () => void) => void
  clearComponentRefs: () => void
  resetUiState: () => void
  requestRender: () => void
  getUiStateSnapshot: () => Map<string, GroupUiState>
}
