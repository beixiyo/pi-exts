/**
 * Statusline 渲染：主行（左侧段落 + 右侧用量段，窄终端从尾部逐段丢弃）
 * + 可选的扩展状态独立行（有状态才出现，主行始终独占）
 */
import type { Theme } from '@earendil-works/pi-coding-agent'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { autoResolve, colorize } from './colors'
import { CONFIG, type LeftSegmentType, type RightSegmentType } from './config'
import type { RightSegmentPart, StatusRowItem } from './segments'

/** 构造 footer 渲染函数
 * color 随段带出：auto 在 normal 档按展开后的段序轮换色板；
 * statusTexts 取扩展状态独立行条目（空数组时不占行，支持按项指定语义 tone） */
export function createRender(
  theme: Theme,
  leftTexts: (type: LeftSegmentType) => string[],
  rightTexts: (type: RightSegmentType) => RightSegmentPart[],
  statusTexts: () => ReadonlyArray<string | StatusRowItem>,
): (width: number) => string[] {
  return (width: number): string[] => {
    // ── 主行左侧：遍历声明，无数据段跳过（左侧不允许 'auto'，index 固定 0 即可）──
    const leftParts = CONFIG.left.flatMap((seg) => leftTexts(seg.type).map((text) => colorize(theme, autoResolve(CONFIG, seg.color, null, 0), text)))
    const dot = colorize(theme, CONFIG.separator.color, CONFIG.separator.left)
    const left = ' ' + leftParts.join(dot)

    // ── 主行右侧：遍历声明（一声明可扩多段）；窄终端从尾部逐段丢弃 ──
    const parts = CONFIG.right.flatMap((seg) => rightTexts(seg.type).map((part) => ({ ...part, color: seg.color })))
    const segments = parts.map((part, index) => colorize(theme, autoResolve(CONFIG, part.color, part.pct, index), part.text))

    const gap = colorize(theme, CONFIG.separator.color, CONFIG.separator.right)
    const kept = [...segments]
    let main: string | undefined
    while (kept.length > 0) {
      const right = kept.join(gap)
      const pad = width - visibleWidth(left) - visibleWidth(right) - 1
      if (pad >= 1) {
        main = left + ' '.repeat(pad) + right
        break
      }
      kept.pop()
    }
    main ??= truncateToWidth(left, width, '')

    // ── 扩展状态独立行：有状态才渲染，默认统一配色，支持单项按语义 tone 原位变色 ──
    if (CONFIG.statusRow.enabled) {
      const items = statusTexts()
      if (items.length > 0) {
        const sep = colorize(theme, CONFIG.statusRow.color, '  ')
        const rendered = items.map((item) => renderStatusItem(theme, item))
        const line = colorize(theme, CONFIG.statusRow.color, ' ') + rendered.join(sep)
        return [main, truncateToWidth(line, width, '…')]
      }
    }
    return [main]
  }
}

function renderStatusItem(theme: Theme, item: string | StatusRowItem) {
  const base = CONFIG.statusRow.color
  if (typeof item === 'string') return colorize(theme, base, item)
  const { text, tone, target } = item
  if (!tone || !target) return colorize(theme, tone ?? base, text)

  // 颜色事件和状态文本可能先后到达；不匹配时保持默认色，不能把整项误标为错误
  const start = text.indexOf(target)
  if (start < 0) return colorize(theme, base, text)
  const end = start + target.length
  return colorize(theme, base, text.slice(0, start))
    + colorize(theme, tone, text.slice(start, end))
    + colorize(theme, base, text.slice(end))
}
