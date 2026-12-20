/**
 * Statusline 段落取数：左侧固定段 + 右侧用量段的文本与百分比来源
 */
import type { ExtensionContext, ReadonlyFooterDataProvider } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import type { QuotaSegment } from '../../lib/quota'
import { CONFIG, type ContextStyle, type LeftSegmentType, type RightSegmentType, type StatuslineLabels } from './config'

/** 右侧用量段产物：显示文本 + 已用百分比（供 auto 变色） */
export interface RightSegmentPart {
  text: string
  pct: number | null
}

/** ACP 后端实时上报的上下文用量（由 acp:session-update 的 usage_update 提供） */
export interface AcpContextUsage {
  agentId: string
  tokens: number
  contextWindow: number
  percent: number
}

/** tokens 人类可读化：≥1M 用 M（≤10M 保留 1 位小数），≥1K 用整数 K，否则原值（已用/总量共用） */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return `${tokens}`
}

/** context 段文本：按 contextStyle 组装；tokens/percent 未知时退占位（labels 提供文案） */
export function contextText(
  style: ContextStyle,
  usage: { tokens: number | null; contextWindow: number; percent: number | null },
  labels: StatuslineLabels,
): string {
  const pct = usage.percent === null ? null : Math.round(usage.percent)
  const used = usage.tokens === null ? null : formatTokens(usage.tokens)
  const total = formatTokens(usage.contextWindow)

  switch (style) {
    case 'pct':
      return pct === null ? `${labels.ctx} ?` : `${labels.ctx} ${pct}% ${labels.used}`
    case 'pct-used':
      return pct === null || used === null ? `${labels.ctx} ?` : `${labels.ctx} ${pct}% ${used}`
    case 'pct-total':
      return pct === null ? `${labels.ctx} ?` : `${labels.ctx} ${pct}%/${total}`
    case 'used-total':
      return used === null ? `${labels.ctx} ?` : `${labels.ctx} ${used}/${total}`
  }
}

/** quota 段文本本地化：仅替换尾部「% used」后缀（文案属展示策略，lib/quota 保持英文契约）；
 * 非百分比形态（如 "OR $4.20"）原样返回 */
export function localizeQuotaText(text: string, used: string): string {
  return used === 'used' ? text : text.replace(/% used$/, `% ${used}`)
}

/** 构造左侧段取文本函数，无数据返回空数组（扩展状态不在主行，见 createStatusTexts） */
export function createLeftTexts(ctx: ExtensionContext, footerData: ReadonlyFooterDataProvider): (type: LeftSegmentType) => string[] {
  return (type) => {
    switch (type) {
      case 'model':
        return [ctx.model?.name ?? ctx.model?.id ?? CONFIG.labels.noModel]
      case 'thinking':
        return [`${CONFIG.labels.thinking} ${ctx.thinkingLevel ?? 'off'}`]
      case 'branch': {
        const branch = footerData.getGitBranch()
        return branch ? [branch] : []
      }
      case 'sessionName': {
        const name = ctx.sessionManager.getSessionName()
        return name ? [name] : []
      }
    }
  }
}

/** 扩展状态文本清洗：先剥全部终端转义序列（SGR 含冒号形式 / OSC / APC / 光标与清屏 CSI，
 * 借 pi-tui 的 stripTerminalSequences），再归一残余控制字符并压缩空白
 * 上游扩展（如 pi-background-tasks）可能把硬编码 ANSI 颜色写进 setStatus 文本，
 * 剥掉后由本扩展统一配色，避免污染色板与单行布局；纯序列状态清洗后为空，不占行 */
export function sanitizeStatusText(text: string): string {
  return stripTerminalSequences(text)
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/ +/g, ' ')
    .trim()
}

/** 扩展状态可声明的主题语义色 */
export type StatusTone = 'accent' | 'warning' | 'error' | 'success'

/** 清洗后文本中的局部着色片段 */
export interface StatusSpan {
  tone: StatusTone
  target: string
}

export interface StatusStyle {
  tone?: StatusTone
  /** 多个局部着色片段（优先于 tone；按首次匹配位置依次上色，重叠片段跳过） */
  spans?: readonly StatusSpan[]
}

export interface StatusRowItem extends StatusStyle {
  key: string
  text: string
}

/** 构造扩展状态独立行条目取数函数：hiddenStatusKeys 过滤 + 清洗 + 可选语义色 */
export function createStatusItems(
  footerData: ReadonlyFooterDataProvider,
  getStyle?: (key: string) => StatusStyle | undefined,
): () => StatusRowItem[] {
  return () =>
    [...footerData.getExtensionStatuses()]
      .filter(([key]) => !CONFIG.hiddenStatusKeys.includes(key))
      .map(([key, status]) => ({
        key,
        text: sanitizeStatusText(status),
        ...getStyle?.(key),
      }))
      .filter((item) => item.text.length > 0)
}

/** 构造扩展状态独立行取文本函数：hiddenStatusKeys 过滤 + 清洗，
 * 无可显示状态时返回空数组（footer 不占行） */
export function createStatusTexts(footerData: ReadonlyFooterDataProvider): () => string[] {
  const items = createStatusItems(footerData)
  return () => items().map((item) => item.text)
}

/** 构造右侧段取文本与用量百分比函数（可一扩多），无数据返回空数组
 * quota 与 acpContextUsage 通过 getter 读取：刷新会整体替换引用，闭包需看到最新值 */
export function createRightTexts(
  ctx: ExtensionContext,
  getQuota: () => QuotaSegment[],
  getAcpContextUsage?: () => AcpContextUsage | undefined,
): (type: RightSegmentType) => RightSegmentPart[] {
  return (type) => {
    switch (type) {
      case 'context': {
        const acp = ctx.model?.provider === 'acp' ? getAcpContextUsage?.() : undefined
        const matchedAcp = acp && (ctx.model?.id === acp.agentId || ctx.model?.id.startsWith(`${acp.agentId}/`)) ? acp : undefined
        const usage = matchedAcp ?? ctx.getContextUsage()
        if (!usage) return []
        return [{ text: contextText(CONFIG.contextStyle, usage, CONFIG.labels), pct: usage.percent ?? null }]
      }

      case 'quota': {
        // 只显示当前模型 provider（及可选 modelId）的段；model 未就绪/切换间隙不显示旧厂商或旧模型池段
        const provider = ctx.model?.provider
        const modelId = ctx.model?.id
        return provider
          ? getQuota()
            .filter((seg) => seg.provider === provider && (seg.modelId === undefined || seg.modelId === modelId))
            .map((seg) => ({ text: localizeQuotaText(seg.text, CONFIG.labels.used), pct: seg.pct }))
          : []
      }
    }
  }
}
