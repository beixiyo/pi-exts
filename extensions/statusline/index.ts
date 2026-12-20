/**
 * Statusline — 声明式配置的彩色 footer（色板参照 tokyonight-pretty_cat.vim）
 *
 * 装配层：配额后台刷新、输入框徽标挂载、footer 组装（主行 + 扩展状态独立行）
 * 配置与默认值见 ./config.ts，颜色见 ./colors.ts，徽标见 ./badge.ts，
 * 段落取数见 ./segments.ts，单行渲染见 ./render.ts
 *
 * 配额数据由 lib/quota 各厂商 adapter 提供（GLM Coding Plan / OpenRouter /
 * DeepSeek / OpenAI），凭证只读 auth.json 与环境变量
 *
 * 输入框徽标通过 getEditorComponent() 装饰现有编辑器（如 pi-vim 的
 * ModalEditor）而非替换，vim 功能不受影响
 *
 * 仅 TUI 模式启用；启动时和每轮结束后刷新配额（节流静默）；配额只拉当前
 * 模型 provider 的厂商，切换模型立即重拉重绘（间隙不显示旧厂商段）
 * 调试：STATUSLINE_DEBUG=1 启动 pi，非法配置项写入 /tmp/statusline-debug.log
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { CustomEditor } from '@earendil-works/pi-coding-agent'
import { fetchQuotas, type QuotaSegment } from '../../lib/quota'
import { SessionBadgeEditor } from './badge'
import { CONFIG } from './config'
import { createRender } from './render'
import { type AcpContextUsage, createLeftTexts, createRightTexts, createStatusItems, type StatusSpan, type StatusStyle, type StatusTone } from './segments'

const STATUS_TONES = new Set<StatusTone>(['accent', 'warning', 'error', 'success'])

function parseStatusSpans(raw: unknown): readonly StatusSpan[] | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) return null
  const spans: StatusSpan[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null
    const { tone, target } = entry as Record<string, unknown>
    if (typeof tone !== 'string' || !STATUS_TONES.has(tone as StatusTone)) return null
    if (typeof target !== 'string' || !target) return null
    spans.push({ tone: tone as StatusTone, target })
  }
  return spans.length > 0 ? spans : undefined
}

function parseStatusTonePayload(payload: unknown): ({ key: string } & StatusStyle) | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const { key, tone, spans } = payload as Record<string, unknown>
  if (typeof key !== 'string' || !key) return undefined
  if (tone !== undefined && tone !== null && (typeof tone !== 'string' || !STATUS_TONES.has(tone as StatusTone))) return undefined
  const parsedSpans = parseStatusSpans(spans)
  if (parsedSpans === null) return undefined
  return {
    key,
    tone: tone === undefined || tone === null ? undefined : tone as StatusTone,
    spans: parsedSpans,
  }
}

function isSameStatusStyle(prev: StatusStyle | undefined, next: StatusStyle): boolean {
  if (prev?.tone !== next.tone) return false
  const prevSpans = prev?.spans
  const nextSpans = next.spans
  if (prevSpans === nextSpans) return true
  if (!prevSpans || !nextSpans || prevSpans.length !== nextSpans.length) return false
  return prevSpans.every((span, index) => span.tone === nextSpans[index]!.tone && span.target === nextSpans[index]!.target)
}

function parseAcpUsageUpdate(payload: unknown): AcpContextUsage | undefined {
  if (!payload || typeof payload !== 'object') return undefined

  const { agentId, update } = payload as { agentId?: unknown; update?: unknown }
  if (typeof agentId !== 'string' || !update || typeof update !== 'object') return undefined

  const { sessionUpdate, used, size } = update as { sessionUpdate?: unknown; used?: unknown; size?: unknown }
  if (
    sessionUpdate !== 'usage_update'
    || typeof used !== 'number' || !Number.isFinite(used) || used < 0
    || typeof size !== 'number' || !Number.isFinite(size) || size <= 0
  ) return undefined

  return { agentId, tokens: used, contextWindow: size, percent: (used / size) * 100 }
}

export default function(pi: ExtensionAPI) {
  let quota: QuotaSegment[] = []
  let acpContextUsage: AcpContextUsage | undefined
  let requestRender: (() => void) | undefined
  let lastFetch = 0
  let fetching = false
  let fetchSeq = 0
  const statusStyles = new Map<string, StatusStyle>()
  /** 当前会话上下文（session_start 后可用），refreshQuota 读它的 model.provider / model.id */
  let currentCtx: ExtensionContext | undefined

  async function refreshQuota(force = false): Promise<void> {
    if (!force && (fetching || Date.now() - lastFetch < CONFIG.quotaRefreshMs)) return
    const model = currentCtx?.model
    if (!model?.provider) return
    const seq = ++fetchSeq

    fetching = true
    lastFetch = Date.now()

    try {
      const next = await fetchQuotas(model.provider, model.id)
      // 仅写回最新一次请求，防止切模型时慢响应覆盖新模型配额
      if (seq === fetchSeq) quota = next
    }
    catch {
      // 静默：保留上次结果，下一轮再试
    }
    finally {
      if (seq === fetchSeq) {
        fetching = false
        requestRender?.()
      }
    }
  }

  pi.on('session_start', async (_event, ctx) => {
    if (ctx.mode !== 'tui') return
    currentCtx = ctx
    acpContextUsage = undefined
    statusStyles.clear()
    void refreshQuota()

    // 输入框徽标：延迟一拍包装。局部扩展先于 package（pi-vim 等）初始化，
    // 立即读 getEditorComponent() 会拿到 undefined 且随后被 package 覆盖；
    // setTimeout(0) 等全部同步 session_start 跑完后再装饰现有编辑器
    if (CONFIG.badge.enabled) {
      setTimeout(() => {
        const existing = ctx.ui.getEditorComponent()
        const base = existing ?? ((tui, theme, kb) => new CustomEditor(tui, theme, kb))
        ctx.ui.setEditorComponent((tui, theme, kb) => new SessionBadgeEditor(base(tui, theme, kb), () => ctx.sessionManager.getSessionName()))
      }, 0)
    }

    ctx.ui.setFooter((tui, theme, footerData) => {
      requestRender = () => tui.requestRender()
      // 分支切换主动重绘；dispose 由 TUI 在替换/关闭 footer 时调用
      const dispose = footerData.onBranchChange(() => tui.requestRender())

      const leftTexts = createLeftTexts(ctx, footerData)
      const rightTexts = createRightTexts(ctx, () => quota, () => acpContextUsage)
      const statusItems = createStatusItems(footerData, (key) => statusStyles.get(key))
      const render = createRender(theme, leftTexts, rightTexts, statusItems)

      return { render, invalidate() {}, dispose }
    })
  })

  // ACP 后端实时上下文用量：轮中即可刷新，避免等 turn_end 或退化为 Pi 侧字符估算
  pi.events.on('acp:session-update', (payload) => {
    const usage = parseAcpUsageUpdate(payload)
    if (!usage) return
    acpContextUsage = usage
    requestRender?.()
  })

  // 每轮结束后配额已变化，刷新一次（内部节流）
  pi.on('turn_end', () => {
    void refreshQuota()
  })

  // 切换模型：改拉新 provider/model 的配额（绕过节流）；渲染层过滤保证间隙不显示旧厂商或旧模型池段
  pi.on('model_select', () => {
    acpContextUsage = undefined
    requestRender?.()
    void refreshQuota(true)
  })

  // 扩展状态独立行语义色：允许扩展按 key 声明主题色（不绕过文本 ANSI 清洗）
  pi.events.on('statusline:status-tone', (payload) => {
    const parsed = parseStatusTonePayload(payload)
    if (!parsed) return
    const { key, ...style } = parsed
    if (isSameStatusStyle(statusStyles.get(key), style)) return
    if (style.tone || style.spans?.length) statusStyles.set(key, style)
    else statusStyles.delete(key)
    requestRender?.()
  })

  // 分支切换会重置 ACP 后端会话，清除旧会话的上下文缓存
  pi.on('session_tree', (event) => {
    if (event.oldLeafId === event.newLeafId) return
    acpContextUsage = undefined
    requestRender?.()
  })

  pi.on('session_shutdown', () => {
    statusStyles.clear()
  })
}
