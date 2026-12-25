/**
 * 每轮改动折叠条与交互式审阅扩展（changes）
 *
 * - 每轮 agent_start 重置本轮基线；拦截原生 edit/write、codemode 嵌套写入与 ACP diff
 * - 每轮 agent_end 结算本轮净改动：有净变化时归档到 ~/.pi/agent/changes/<sessionKey>/turns/<turnId>.json，
 *   并在该轮底部追加可点击折叠条（支持三层展开与宽度自适应双栏/单栏语法高亮 diff）
 * - 磁盘缓存由 lib/lru-cache 按 TTL / maxSessions / maxTotalBytes 自动裁剪并保护活跃会话，绝不污染 session JSONL
 * - 严格只读设计：绝不执行任何 git 写操作
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { isViewportTUI, type TUI } from '@earendil-works/pi-tui'
import { toolPath } from '../../lib/tool-icons'
import { type ChangesConfig, loadConfig } from './config'
import { collectGitChanges, collectSessionChanges, computeTurnChanges, formatBytes, readGitHead, turnArchiveToChangeItems } from './diff'
import { ChangesStore, type ChangesStoreOptions, type TurnChangesEntryData } from './store'
import { CHANGES_TURN_ENTRY, renderTurnChangesBar } from './turn-bar'
import { openChangesViewer } from './viewer'
import { isArr, isObj, isStr } from '../../lib/is'

const COMMAND_ACTIONS = [
  { value: 'open', label: 'open', description: 'Open interactive changes reviewer' },
  { value: 'status', label: 'status', description: 'Show changed files count and cache usage' },
  { value: 'clear', label: 'clear', description: 'Reset current session baseline (files & git untouched)' },
  { value: 'prune', label: 'prune', description: 'Prune expired or excess cached sessions' },
] as const

export default function(pi: ExtensionAPI) {
  const config = loadConfig()
  if (!config.enabled) return

  registerChangesExtension(pi, config)
}

/** 可注入配置与缓存根目录的内部注册入口，供单元测试使用 */
export function registerChangesExtension(
  pi: ExtensionAPI,
  config: ChangesConfig,
  options: RegisterChangesOptions = {},
) {
  const store = new ChangesStore(config, options.storeOptions)
  let currentSessionId = ''
  let currentCwd = process.cwd()
  let currentProjectTrusted = false
  let hostTui: TUI | undefined
  let active = false

  const syncHeadAsync = (sessionId: string, cwd: string) => {
    void readGitHead(cwd)
      .then((head) => {
        if (sessionId === currentSessionId) {
          store.setHeadAtStart(sessionId, head)
        }
      })
      .catch(() => {})
  }

  // 注册每轮底部改动折叠条渲染器（即使 /reload 先渲染时间线、再发 session_start，也能按 sessionId+turnId 独立读取归档）
  pi.registerEntryRenderer<TurnChangesEntryData>(CHANGES_TURN_ENTRY, (entry, { expanded }, theme) => {
    return renderTurnChangesBar(entry.data, expanded, theme, {
      config,
      projectTrusted: currentProjectTrusted,
      scrollable: () => hostTui === undefined || isViewportTUI(hostTui),
      loadTurnArchive: (sessionId, turnId) => store.readTurnArchive(sessionId, turnId),
    })
  })

  pi.on('session_start', (_event, ctx) => {
    active = ctx.mode === 'tui'
    if (!active) {
      currentSessionId = ''
      hostTui = undefined
      return
    }
    currentSessionId = ctx.sessionManager.getSessionId()
    currentCwd = ctx.cwd
    currentProjectTrusted = ctx.isProjectTrusted?.() ?? false

    store.activateSession(currentSessionId, currentCwd)
    syncHeadAsync(currentSessionId, currentCwd)

    // 捕获 TUI 实例以判断当前终端是否支持视口滚轮（同 acp 扩展）
    if (ctx.hasUI) {
      ctx.ui.setWidget?.('changes-host', (tui) => {
        hostTui = tui
        return { render: () => [], invalidate() {} }
      })
    }
  })

  pi.on('session_shutdown', () => {
    active = false
    currentSessionId = ''
    hostTui = undefined
    store.dispose()
  })

  // 每轮开始清空本轮内存基线，隔离上一轮的改动
  pi.on('agent_start', (_event, ctx) => {
    if (!active) return
    const sessionId = ctx.sessionManager.getSessionId()
    currentCwd = ctx.cwd
    if (sessionId !== currentSessionId) {
      currentSessionId = sessionId
      store.activateSession(sessionId, ctx.cwd)
    }
    store.beginTurn()
  })

  // 同时拦截顶层调用与 codemode 嵌套调用（包含 parentToolCallId），仅只读预捕获基线，不阻断工具
  pi.on('tool_call', (event) => {
    if (!active) return
    if (event.toolName !== 'edit' && event.toolName !== 'write') return
    const rawPath = toolPath(event.input)
    if (!rawPath) return
    store.prepareCapture(event.toolCallId, rawPath, event.toolName)
  })

  pi.on('tool_execution_end', (event) => {
    if (!active) return
    if (event.toolName !== 'edit' && event.toolName !== 'write') return
    store.commitCapture(event.toolCallId, !event.isError)
  })

  // 订阅 ACP 后端广播的工具更新，收集其中的 diff 路径与首次 oldText
  const unsubAcp = pi.events?.on?.('acp:session-update', (payload: unknown) => {
    if (!active) return
    for (const diff of extractAcpDiffs(payload)) {
      store.recordAcpDiff(diff.path, diff.oldText)
    }
  })

  // 每轮结束结算本轮净改动：归档到磁盘缓存并在本轮底部追加折叠条
  pi.on('agent_end', (_event, ctx) => {
    if (!active) return
    const cwd = ctx.cwd || currentCwd
    const turnChanges = computeTurnChanges(store.takeActiveTurnSnapshots(), cwd, config, store.diffCache)
    const entryData = store.saveTurnArchive(cwd, turnChanges)
    if (entryData && config.showTurnBar) {
      pi.appendEntry(CHANGES_TURN_ENTRY, entryData)
    }
  })

  if (config.commandName !== false) {
    pi.registerCommand(config.commandName, {
      description: 'Review net file changes (last turn, full session, or read-only git; never modifies git)',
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
        const sessionId = ctx.sessionManager.getSessionId()
        currentCwd = ctx.cwd
        currentProjectTrusted = ctx.isProjectTrusted?.() ?? false
        if (sessionId !== currentSessionId) {
          currentSessionId = sessionId
          store.activateSession(sessionId, ctx.cwd)
        }

        const action = args.trim().toLowerCase().split(/\s+/)[0] || 'open'

        if (action === 'status') {
          const lastTurn = turnArchiveToChangeItems(store.readLastTurnArchive(), ctx.cwd)
          const items = collectSessionChanges(store, ctx.cwd, config)
          const added = items.reduce((sum, item) => sum + item.added, 0)
          const removed = items.reduce((sum, item) => sum + item.removed, 0)
          const stats = store.getCacheStats()
          const summary = items.length > 0
            ? `${items.length} session file(s) (+${added} -${removed}), ${lastTurn.length} in last turn`
            : 'no net file changes'
          ctx.ui.notify(
            `changes: ${summary} · cache: ${stats.sessionCount} session(s), ${formatBytes(stats.totalBytes)}`,
            'info',
          )
          return
        }

        if (action === 'clear') {
          const head = await readGitHead(ctx.cwd)
          const had = store.clearCurrentSession(head)
          ctx.ui.notify(
            had
              ? 'Cleared current session change baseline (files & git untouched)'
              : 'Current session baseline is already empty',
            'info',
          )
          return
        }

        if (action === 'prune') {
          const report = store.prune()
          ctx.ui.notify(
            `Pruned ${report.evictedSessions} cached session(s), freed ${formatBytes(report.freedBytes)} (${report.remainingSessions} remaining, ${
              formatBytes(report.totalBytes)
            })`,
            'info',
          )
          return
        }

        if (action !== 'open') {
          ctx.ui.notify(`Usage: /${config.commandName} [open|status|clear|prune]`, 'warning')
          return
        }

        if (!ctx.hasUI) {
          const lastTurn = turnArchiveToChangeItems(store.readLastTurnArchive(), ctx.cwd)
          const items = lastTurn.length > 0 ? lastTurn : collectSessionChanges(store, ctx.cwd, config)
          if (items.length === 0) {
            ctx.ui.notify('No net file changes in this session', 'info')
            return
          }
          const lines = items.map((item) => `${item.status[0]!.toUpperCase()} ${item.displayPath} (+${item.added} -${item.removed})`)
          ctx.ui.notify(lines.join('\n'), 'info')
          return
        }

        const initialHead = await readGitHead(ctx.cwd)
        await openChangesViewer(ctx, {
          config,
          cwd: ctx.cwd,
          projectTrusted: currentProjectTrusted,
          getHeadAtStart: () => store.getManifest()?.headAtStart,
          initialHead,
          loadTurnChanges: () => turnArchiveToChangeItems(store.readLastTurnArchive(), ctx.cwd),
          loadSessionChanges: () => collectSessionChanges(store, ctx.cwd, config),
          loadGitChanges: () => collectGitChanges(ctx.cwd, store.getTrackedPaths(), config, store.diffCache),
          readCurrentHead: () => readGitHead(ctx.cwd),
          resetSessionBaseline: (head) => {
            store.clearCurrentSession(head)
          },
        })
      },
    })
  }

  return { store, unsubAcp }
}

/** 从 ACP acp:session-update 事件载荷中提取 diff 块（未知格式安全忽略） */
export function extractAcpDiffs(payload: unknown): Array<{ path: string; oldText: string | null | undefined }> {
  if (!isObj(payload)) return []
  const update = (payload as { update?: unknown }).update
  if (!isObj(update)) return []

  const kind = (update as { sessionUpdate?: unknown }).sessionUpdate
  if (kind !== 'tool_call' && kind !== 'tool_call_update') return []

  const content = (update as { content?: unknown }).content
  if (!isArr(content)) return []

  const diffs: Array<{ path: string; oldText: string | null | undefined }> = []
  for (const block of content) {
    if (!isObj(block)) continue
    const rec = block as Record<string, unknown>
    if (rec.type !== 'diff' || !isStr(rec.path) || !rec.path.trim()) continue
    const oldText = isStr(rec.oldText) || rec.oldText === null ? rec.oldText : undefined
    diffs.push({ path: rec.path, oldText })
  }
  return diffs
}

export interface RegisterChangesOptions {
  storeOptions?: ChangesStoreOptions
}
