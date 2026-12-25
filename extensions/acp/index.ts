import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from '@earendil-works/pi-coding-agent'
import { isViewportTUI, type TUI } from '@earendil-works/pi-tui'
import { toolIconsEnabled } from '../../lib/tool-icons'
import { BINDING_ENTRY, findBinding } from './bindings'
import { discover, modelEntries, readCatalog, writeCatalog } from './catalog'
import { commandHash, readAgents } from './config'
import { abortable } from './connection'
import { createUpdateHooks } from './hooks'
import { createProvider } from './provider'
import { ACP_TOOLS_ENTRY, ACP_TOOLS_LIVE_ENTRY, createAcpToolView, renderLiveTools, renderToolSnapshot, type ToolSnapshot } from './tool-view'
import { collectUserInput, type UserInput } from './turn'

const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** ACP v1 provider；未配置 agent 时不注册任何模型，也不启动进程 */
export default function(pi: ExtensionAPI) {
  const agents = readAgents()
  if (!agents.length) return

  let ctx: ExtensionContext | undefined
  let mainInput: UserInput | null | undefined
  let toolTui: TUI | undefined
  // 归档 renderer 拿不到 TUI；用 widget 的宿主判断是否支持鼠标，未知时不截断
  const toolRenderOptions = {
    showIcons: toolIconsEnabled(),
    scrollable: () => toolTui !== undefined && isViewportTUI(toolTui),
    terminalRows: () => toolTui?.terminal.rows ?? process.stdout.rows,
  }
  let mainSignal: AbortSignal | undefined

  const pending = new Map<string, ReturnType<typeof discover>>()
  const lifetime = new AbortController()
  const warn = (ctx: ExtensionContext | undefined, message: string) => {
    if (ctx?.hasUI) ctx.ui.notify(message, 'warning')
    else process.stderr.write(`${message}\n`)
  }

  const toolView = createAcpToolView()
  let refreshToolPanel: (() => void) | undefined
  const closeToolPanel = () => {
    if (!refreshToolPanel) return
    refreshToolPanel = undefined
    if (ctx?.hasUI && ctx.mode === 'tui') ctx.ui.setWidget('acp-tools', undefined)
  }
  const clearToolView = () => {
    toolView.clear()
    closeToolPanel()
  }

  pi.registerEntryRenderer<ToolSnapshot>(ACP_TOOLS_ENTRY, (entry, { expanded }, theme) => {
    // 有锚点的快照由原位置渲染；旧快照和非交互快照仍独立显示
    if (entry.data?.anchor) return
    return renderToolSnapshot(entry.data, expanded, ctx?.cwd ?? process.cwd(), theme, toolRenderOptions)
  })

  pi.registerEntryRenderer<string>(ACP_TOOLS_LIVE_ENTRY, (entry, { expanded }, theme) => {
    const anchor = entry.data
    if (!anchor) return
    const archived = () => {
      const match = ctx?.sessionManager.getBranch().findLast((item) =>
        item.type === 'custom' && item.customType === ACP_TOOLS_ENTRY && (item.data as ToolSnapshot | undefined)?.anchor === anchor
      )
      return match?.type === 'custom' ? match.data as ToolSnapshot : undefined
    }
    const cwd = ctx?.cwd ?? process.cwd()
    // /reload 会先重建聊天视图、再发 session_start；延迟解析归档，避免漏掉卡片
    if (!ctx) return renderLiveTools(toolView, () => false, expanded, cwd, theme, archived, () => ctx !== undefined, toolRenderOptions)
    return renderToolSnapshot(archived(), expanded, cwd, theme, toolRenderOptions)
  })

  const hooks = createUpdateHooks(agents, (message) => warn(ctx, message))
  const provider = createProvider(agents, {
    context: () => ctx,
    input: (options) => {
      if (!ctx || !mainSignal || options?.signal !== mainSignal || options.sessionId !== ctx.sessionManager.getSessionId()) return
      const input = mainInput
      mainInput = undefined
      return input
    },
    lookup: (ctx, route) => findBinding(ctx.sessionManager, route),
    save: (_ctx, binding) => pi.appendEntry(BINDING_ENTRY, binding),
    warn,
    event: (data) => {
      if (toolView.update(data.update) && ctx?.hasUI && ctx.mode === 'tui') {
        if (refreshToolPanel) refreshToolPanel()
        else {
          const { cwd, ui } = ctx
          ui.setWidget('acp-tools', (tui, theme) => {
            toolTui = tui
            refreshToolPanel = () => tui.requestRender()
            const keyboardOnly = !isViewportTUI(tui)
            return renderLiveTools(toolView, () => true, keyboardOnly && ui.getToolsExpanded(), cwd, theme, undefined, undefined, {
              ...toolRenderOptions,
              toolsExpanded: keyboardOnly ? () => ui.getToolsExpanded() : undefined,
            })
          })
        }
      }
      hooks.emit(data)
      pi.events.emit('acp:session-update', data)
    },
  })

  const known = (cwd: string) => agents.flatMap((agent) => modelEntries(agent, readCatalog(agent, cwd)))
  const initialCwd = process.cwd()

  function register(cwd: string) {
    pi.registerProvider('acp', {
      name: 'Agent Client Protocol',
      api: 'acp-stdio',
      baseUrl: 'acp://stdio',
      apiKey: 'local-acp-cli', // Pi 的 legacy 注册哨兵，不发送给 agent
      streamSimple: provider.stream,
      models: known(cwd),
      async refreshModels({ signal, allowNetwork, force }): Promise<ProviderModelConfig[]> {
        if (!allowNetwork) return known(cwd)
        const activeSignal = AbortSignal.any([lifetime.signal, signal])

        return (await Promise.all(agents.map(async (agent) => {
          const fresh = !force && readCatalog(agent, cwd, CATALOG_MAX_AGE_MS)
          if (fresh) return modelEntries(agent, fresh)
          let catalog = readCatalog(agent, cwd)

          try {
            const key = JSON.stringify([cwd, agent.id])
            let request = pending.get(key)
            if (!request) {
              request = discover(agent, cwd, lifetime.signal).then((result) => {
                lifetime.signal.throwIfAborted()
                writeCatalog(agent, cwd, result)
                return result
              }).finally(() => pending.delete(key))
              pending.set(key, request)
            }
            catalog = await abortable(() => request, activeSignal)
          }
          catch (error) {
            activeSignal.throwIfAborted()
            warn(ctx, `ACP model discovery failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
          }
          return modelEntries(agent, catalog)
        }))).flat()
      },
    })
  }

  register(initialCwd)

  pi.registerCommand('acp-refresh', {
    description: 'Refresh ACP models now, bypassing the catalog cache',
    async handler(_args, context) {
      const result = await context.modelRegistry.refresh({ providers: ['acp'], force: true, signal: lifetime.signal })
      if (!result.aborted) {
        const error = result.errors.get('acp')
        context.ui.notify(error ? `ACP refresh failed: ${error.message}` : 'ACP model refresh finished', error ? 'warning' : 'info')
      }
    },
  })

  pi.on('session_start', (_event, context) => {
    ctx = context
    if (ctx.cwd !== initialCwd) register(ctx.cwd)
    // /reload 可能在 session_start 前渲染归档；捕获宿主后由 widget 注册触发重绘
    if (ctx.hasUI && ctx.mode === 'tui') {
      ctx.ui.setWidget('acp-tool-host', (tui) => {
        toolTui = tui
        tui.requestRender()
        return { render: () => [], invalidate() {} }
      })
    }
  })

  pi.on('context', (event, context) => {
    if (context.model?.provider !== 'acp') return
    ctx = context
    mainSignal = context.signal
    mainInput = collectUserInput(event.messages)
  })

  pi.on('agent_start', clearToolView)
  pi.on('model_select', (event) => {
    if (event.model.provider !== 'acp') clearToolView()
  })

  // 回复过程中插话：立即转给支持插话的后端，消息仍按 Pi 的排队投递，保证会话记录顺序
  pi.on('input', (event, context) => {
    if (event.streamingBehavior !== 'steer' || context.model?.provider !== 'acp') return
    // 命令、提示词模板和技能需要 Pi 展开，原文转发会丢失内容
    if (event.text.trimStart().startsWith('/')) return
    const content: UserInput = event.images?.length ? [{ type: 'text', text: event.text }, ...event.images] : event.text
    void provider.steer(content)
  })

  pi.on('turn_end', (event) => {
    if (event.message.role !== 'assistant' || event.message.provider !== 'acp') return
    const snapshot = toolView.take()
    closeToolPanel()
    if (snapshot) pi.appendEntry<ToolSnapshot>(ACP_TOOLS_ENTRY, snapshot)
  })

  pi.on('agent_end', () => {
    clearToolView()
    provider.settle()
    mainInput = undefined
    mainSignal = undefined
  })

  pi.on('session_before_compact', (_event, context) => context.model?.provider === 'acp' ? { cancel: true } : undefined)

  pi.on('session_tree', async (event, context) => {
    if (event.oldLeafId === event.newLeafId) return
    clearToolView()
    // 即使跳回共同祖先，也不能接回此前分支上的 ACP 会话
    for (const agent of agents) {
      if (
        !context.sessionManager.getEntries().some((entry) =>
          entry.type === 'custom' && entry.customType === BINDING_ENTRY
          && (entry.data as { agentId?: string } | undefined)?.agentId === agent.id
        )
      ) continue
      pi.appendEntry(BINDING_ENTRY, {
        owner: context.sessionManager.getSessionId(),
        agentId: agent.id,
        cwd: context.cwd,
        commandHash: commandHash(agent),
        sessionId: null,
      })
    }
    await provider.reset()
  })

  pi.on('session_shutdown', async () => {
    clearToolView()
    lifetime.abort()
    toolTui = undefined
    mainInput = undefined
    mainSignal = undefined
    await Promise.all([provider.reset(), hooks.close()])
    ctx = undefined
  })
}
