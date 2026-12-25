/**
 * 工具调用与 codemode 分组折叠扩展
 *
 * - 连续工具调用与 codemode 自动归为同一组；遇到非空 assistant 正文、用户消息、错误提示等自动新开区域
 * - 三层交互：1 行汇总 ↔ 每条 1 行清单 ↔ 原生完整卡片（完整保留 tool-icons、diff-highlight 与第三方渲染器）
 * - 默认运行中显示正在执行的条目，运行完毕自动折叠；全部行为可通过 settings.json 的 "@jl-org/pi-exts".toolGroup 键配置
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageStartEvent,
  SessionEntry,
  Theme,
} from '@earendil-works/pi-coding-agent'
import { attachToolGroupBridge, createToolGroupController } from './bridge'
import { loadConfig, type ToolGroupConfig } from './config'
import { type DerivedGroups, deriveToolGroups, type LiveCallState } from './grouping'

type AgentMessage = MessageStartEvent['message']
type ReadonlySessionManager = ExtensionContext['sessionManager']

const COMMAND_ACTIONS = [
  { value: 'toggle', label: 'toggle', description: 'Toggle all tool groups' },
  { value: 'expand', label: 'expand', description: 'Expand all tool groups to list view' },
  { value: 'collapse', label: 'collapse', description: 'Collapse all tool groups and thinking blocks' },
  { value: 'thinking', label: 'thinking', description: 'Toggle, expand, or collapse thinking blocks' },
  { value: 'status', label: 'status', description: 'Show current tool-group status' },
] as const

export default function(pi: ExtensionAPI) {
  const config = loadConfig()
  if (!config.enabled) return

  registerToolGroupExtension(pi, config)
}

/** 可注入配置的内部注册入口，供单元测试使用 */
export function registerToolGroupExtension(
  pi: ExtensionAPI,
  config: ToolGroupConfig,
  options: RegisterOptions = {},
) {
  let sessionManager: ReadonlySessionManager | undefined
  let currentCtx: ExtensionContext | undefined
  let streamingMessage: AgentMessage | undefined
  let isAgentRunning = false
  let active = false
  const liveCalls = new Map<string, LiveCallState>()

  // 惰性缓存：同一次 session/事件版本内多个组件共享同一份分组结果，避免每帧重复扫历史
  let revision = 0
  let cachedRevision = -1
  let cachedEntriesRef: readonly SessionEntry[] | undefined
  let cachedEntriesLen = -1
  let cachedLeafId: string | null | undefined
  let cachedGroups: DerivedGroups = {
    groups: [],
    callToGroup: new Map(),
    groupedCallIds: new Set(),
    absorbedThinkingCallIds: new Set(),
  }

  const markDirty = () => {
    revision++
  }

  const getDerivedGroups = (): DerivedGroups => {
    const entries = sessionManager ? sessionManager.buildContextEntries() : []
    const leafId = sessionManager?.getLeafId()
    const entriesUnchanged = entries === cachedEntriesRef
      || (entries.length === cachedEntriesLen && leafId === cachedLeafId)

    if (cachedRevision === revision && entriesUnchanged) {
      return cachedGroups
    }

    cachedGroups = deriveToolGroups({
      entries,
      config,
      streamingMessage,
      liveCalls,
      componentHints: controller.collectComponentHints(),
      isAgentRunning,
    })
    cachedRevision = revision
    cachedEntriesRef = entries
    cachedEntriesLen = entries.length
    cachedLeafId = leafId
    return cachedGroups
  }

  const controller = createToolGroupController({
    config,
    getDerivedGroups,
    getTheme: (): Theme | undefined => currentCtx?.ui.theme ?? options.fallbackTheme,
    getCwd: () => currentCtx?.cwd ?? sessionManager?.getCwd() ?? process.cwd(),
    onComponentMutated: markDirty,
    now: options.now,
  })

  const detach = attachToolGroupBridge(controller)

  const syncGlobalToolsCollapsed = (ui: ExtensionContext['ui'] | undefined) => {
    if (!ui || !config.defaultCollapsed || config.expandNativeOnMemberOpen) return
    if (ui.getToolsExpanded?.() !== true) return
    controller.runInternalSetExpanded(() => {
      ui.setToolsExpanded?.(false)
    })
  }

  const bindContext = (ctx: ExtensionContext, resetState: boolean) => {
    active = ctx.mode === 'tui'
    currentCtx = ctx
    sessionManager = ctx.sessionManager
    if (resetState || !active) {
      streamingMessage = undefined
      isAgentRunning = false
      liveCalls.clear()
      controller.resetUiState()
      if (active) syncGlobalToolsCollapsed(ctx.ui)
    }
    markDirty()
  }

  pi.on('session_start', (_event, ctx) => {
    bindContext(ctx, true)
  })

  pi.on('session_tree', (_event, ctx) => {
    bindContext(ctx, true)
  })

  pi.on('session_compact', (_event, ctx) => {
    controller.clearComponentRefs()
    bindContext(ctx, false)
  })

  pi.on('session_shutdown', () => {
    active = false
    streamingMessage = undefined
    isAgentRunning = false
    liveCalls.clear()
    controller.resetUiState()
    detach()
  })

  pi.on('agent_start', (_event, ctx) => {
    if (!active) return
    currentCtx = ctx
    sessionManager = ctx.sessionManager
    isAgentRunning = true
    markDirty()
  })

  pi.on('message_start', (event, ctx) => {
    if (!active) return
    currentCtx = ctx
    sessionManager = ctx.sessionManager
    if (event.message.role === 'assistant') {
      streamingMessage = event.message
      isAgentRunning = true
    }
    else {
      streamingMessage = undefined
    }
    markDirty()
  })

  pi.on('message_update', (event, ctx) => {
    if (!active) return
    currentCtx = ctx
    if (event.message.role === 'assistant') {
      streamingMessage = event.message
      markDirty()
    }
  })

  pi.on('message_end', (event, ctx) => {
    if (!active) return
    currentCtx = ctx
    if (event.message.role === 'assistant') {
      streamingMessage = undefined
      markDirty()
    }
  })

  pi.on('tool_execution_start', (event, ctx) => {
    if (!active || event.parentToolCallId) return
    currentCtx = ctx
    sessionManager = ctx.sessionManager
    isAgentRunning = true
    const now = options.now ? options.now() : Date.now()
    const existing = liveCalls.get(event.toolCallId)
    liveCalls.set(event.toolCallId, {
      id: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
      running: true,
      settled: false,
      isError: false,
      startedAt: existing?.startedAt ?? now,
    })
    markDirty()
  })

  pi.on('tool_execution_update', (event, ctx) => {
    if (!active || event.parentToolCallId) return
    currentCtx = ctx
    const existing = liveCalls.get(event.toolCallId)
    const now = options.now ? options.now() : Date.now()
    liveCalls.set(event.toolCallId, {
      id: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
      running: true,
      settled: false,
      isError: false,
      startedAt: existing?.startedAt ?? now,
      partialResult: event.partialResult,
    })
    markDirty()
  })

  pi.on('tool_execution_end', (event, ctx) => {
    if (!active || event.parentToolCallId) return
    currentCtx = ctx
    const existing = liveCalls.get(event.toolCallId)
    const now = options.now ? options.now() : Date.now()
    liveCalls.set(event.toolCallId, {
      id: event.toolCallId,
      toolName: event.toolName,
      args: existing?.args,
      running: false,
      settled: true,
      isError: Boolean(event.isError),
      startedAt: existing?.startedAt,
      endedAt: now,
      durationMs: event.durationMs,
      result: event.result,
    })
    markDirty()
    // 运行中若手动点开过原生全量预览，且所属组未被手动锁定展开，跑完自动折回时一并复位原生高度上限
    if (config.defaultCollapsed && !config.expandNativeOnMemberOpen) {
      const ref = getDerivedGroups().callToGroup.get(event.toolCallId)
      const groupState = ref ? controller.getUiStateSnapshot().get(ref.group.id) : undefined
      if (groupState?.expanded === undefined) {
        controller.resetMemberNativeExpanded(event.toolCallId)
      }
    }
  })

  pi.on('agent_end', (_event, ctx) => {
    if (!active) return
    currentCtx = ctx
    streamingMessage = undefined
    isAgentRunning = false
    // 异常中止时避免残留假 running 状态，并在回合结束自动收起时复位原生高度上限
    const now = options.now ? options.now() : Date.now()
    for (const live of liveCalls.values()) {
      if (live.running) {
        live.running = false
        live.settled = true
        live.endedAt = now
      }
    }
    markDirty()
    if (config.defaultCollapsed && !config.expandNativeOnMemberOpen) {
      const uiSnapshot = controller.getUiStateSnapshot()
      for (const group of getDerivedGroups().groups) {
        if (uiSnapshot.get(group.id)?.expanded !== undefined) continue
        for (const member of group.members) {
          controller.resetMemberNativeExpanded(member.id)
        }
      }
    }
    controller.requestRender()
  })

  if (config.commandName !== false) {
    pi.registerCommand(config.commandName, {
      description: 'Expand, collapse, or inspect grouped tool calls',
      getArgumentCompletions(prefix) {
        const lower = prefix.trim().toLowerCase()
        const matches = COMMAND_ACTIONS.filter((item) => item.value.startsWith(lower))
        return matches.length > 0 ? matches.map((item) => ({ ...item })) : null
      },
      async handler(args, ctx) {
        if (ctx.mode !== 'tui') {
          ctx.ui.notify(`/${config.commandName} requires TUI mode`, 'warning')
          return
        }
        currentCtx = ctx
        sessionManager = ctx.sessionManager
        const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean)
        const action = tokens[0] ?? 'toggle'

        if (action === 'status') {
          const groups = getDerivedGroups().groups
          const running = groups.filter((group) => group.hasRunning).length
          const thoughts = groups.reduce((sum, group) => sum + group.thinkingCount, 0)
          ctx.ui.notify(
            `tool-group: ${groups.length} group(s), ${running} running, ${thoughts} grouped thought(s) (mode=${config.runningBehavior}, thinking=${config.foldThinking ? config.thinkingRunningBehavior : 'off'})`,
            'info',
          )
          return
        }

        if (action === 'thinking') {
          const sub = tokens[1] ?? 'toggle'
          if (sub !== 'toggle' && sub !== 'expand' && sub !== 'collapse') {
            ctx.ui.notify(`Usage: /${config.commandName} thinking [toggle|expand|collapse]`, 'warning')
            return
          }
          const result = controller.setAllThinkingExpanded(sub)
          ctx.ui.notify(
            `${result.expanded ? 'Expanded' : 'Collapsed'} ${result.changed} thinking block(s)`,
            'info',
          )
          return
        }

        if (action !== 'toggle' && action !== 'expand' && action !== 'collapse') {
          ctx.ui.notify(`Usage: /${config.commandName} [toggle|expand|collapse|thinking|status]`, 'warning')
          return
        }

        const result = controller.setAllGroupsExpanded(action)
        if (!result.expanded) syncGlobalToolsCollapsed(ctx.ui)
        if (result.total === 0) {
          ctx.ui.notify('No tool groups in current transcript', 'info')
          return
        }
        ctx.ui.notify(
          `${result.expanded ? 'Expanded' : 'Collapsed'} ${result.changed}/${result.total} tool group(s)`,
          'info',
        )
      },
    })
  }

  return { controller, detach, getDerivedGroups }
}

interface RegisterOptions {
  fallbackTheme?: Theme
  now?: () => number
}
