/**
 * edit 工具 diff 语法高亮与宽度自适应单栏/双栏渲染
 *
 * 通过 registerToolRenderer 仅覆写 edit 的展示层（不接管执行逻辑）：
 * - 默认根据可用宽度自动切换双栏（Side-by-Side）与单栏（Unified）diff，可配置 layout 与 splitMinWidth
 * - 默认将外层卡片从 toolSuccessBg 绿底改为中性底色 toolPendingBg（可配置）
 * - diff 增/删行默认参照 vv-git.nvim 配色（单栏铺满卡片全宽，双栏落在卡片边框内对称对齐）
 * - 兼容 renderShell: 'self'、tool-group 及 tool-icons（无论加载顺序如何）
 *
 * 完整配置项与默认值见 ./config.ts（读取 ~/.pi/agent/settings.json 或 <cwd>/.pi/settings.json 的 "@jl-org/pi-exts".diffHighlight 键）
 */
import type { EditToolDetails, ExtensionAPI, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent'
import { Box, type Component, Spacer, Text } from '@earendil-works/pi-tui'
import { type DiffHighlightConfig, loadConfig } from './config'
import { createFullBleedBoxBgFn, resolveContainerBgAnsi, resolveDiffPalette } from './render'
import { HighlightedDiff } from './split'

const diffComponents = new WeakMap<EditCallBox, HighlightedDiff>()

export default function(pi: ExtensionAPI) {
  const config = loadConfig()
  if (!config.enabled) return
  pi.registerToolRenderer((name, next) => diffHighlightRenderer(name, next, config))
}

function diffHighlightRenderer(
  name: string,
  next: () => ToolRenderers | undefined,
  config: DiffHighlightConfig,
): ToolRenderers | undefined {
  const original = next()
  if (name !== 'edit' || !original?.renderCall || !original.renderResult) return original

  const originalRenderCall = original.renderCall
  const originalRenderResult = original.renderResult

  return {
    ...original,
    renderCall(args, theme, context) {
      const component = originalRenderCall(args, theme, context)
      const box = findEditBox(component)
      if (box) {
        const changed = patchEditBox(box, extractFilePath(args), theme, config, Boolean(context.isError))
        if (changed && component !== box) invalidateShellOnly(component)
      }
      return component
    },
    renderResult(result, options, theme, context) {
      const component = originalRenderResult(result, options, theme, context)
      const filePath = extractFilePath(context.args)

      // 内置 editRenderers.renderResult 会就地重建 callComponent.children，必须立即重新注入
      const callBox = findEditBox((context.state as EditRenderState | undefined)?.callComponent)
      if (callBox) {
        patchEditBox(callBox, filePath, theme, config, Boolean(context.isError))
      }

      // 兼容缺失 callComponent 或结果 diff 独立输出时的原生 fallback Container（[Spacer, Text]）
      if (!context.isError) {
        const resultDiff = (result.details as EditToolDetails | undefined)?.diff
        if (typeof resultDiff === 'string' && isNativeFallbackDiffContainer(component)) {
          patchFallbackContainer(component, resultDiff, filePath, theme, context.outputPad, config)
        }
      }

      return component
    },
  }
}

/**
 * Pi editRenderers 适配层：校验 Box 形状与状态后注入高亮组件与背景函数
 * 返回是否改动了 Box 结构/背景
 */
function patchEditBox(
  box: EditCallBox,
  filePath: string | undefined,
  theme: Theme,
  config: DiffHighlightConfig,
  isError: boolean,
): boolean {
  const diffText = readEditBoxDiff(box)
  if (diffText === undefined) return false
  if (box.children.length < 3) return false

  const palette = resolveDiffPalette(theme, config)
  if (!palette) return false

  const failed = isError || Boolean(box.settledError)
  const canSetBg = typeof box.setBgFn === 'function'

  // 错误态优先：若 preview 曾成功但实际执行失败，确保卡片为 toolErrorBg 而非成功绿底，
  // 且仅在能控制背景函数时才启用 fullBleed，避免全宽组件与 Box 背景不匹配
  let outerBgAnsi: string | null
  let effectiveFullBleed: boolean
  if (failed) {
    outerBgAnsi = getThemeBgSafe(theme, 'toolErrorBg')
    effectiveFullBleed = false
    if (canSetBg) {
      box.setBgFn!((text: string) => theme.bg('toolErrorBg', text))
    }
  }
  else {
    const resolvedCardBg = resolveContainerBgAnsi(theme, config.cardBg)
    outerBgAnsi = resolvedCardBg === undefined ? getThemeBgSafe(theme, 'toolSuccessBg') : resolvedCardBg
    effectiveFullBleed = config.fullBleed && canSetBg
    if (canSetBg && (config.cardBg.kind !== 'native' || effectiveFullBleed)) {
      box.setBgFn!(createFullBleedBoxBgFn(palette, outerBgAnsi, effectiveFullBleed))
    }
  }

  const outerBgRestore = outerBgAnsi ?? '\x1b[49m'
  const existing = diffComponents.get(box)
  let diffComponent: HighlightedDiff
  if (existing) {
    existing.update(diffText, filePath, theme, config, palette, effectiveFullBleed, outerBgRestore)
    diffComponent = existing
  }
  else {
    diffComponent = new HighlightedDiff(diffText, filePath, theme, config, palette, effectiveFullBleed, outerBgRestore)
    diffComponents.set(box, diffComponent)
  }

  if (box.children[2] !== diffComponent) {
    box.children[2] = diffComponent
  }
  // 仅失效 Box 自身行缓存，避免递归清空刚复用的 HighlightedDiff 内部渲染缓存
  if (typeof box.invalidateCache === 'function') {
    box.invalidateCache()
  }
  else {
    box.invalidate()
  }
  return true
}

function patchFallbackContainer(
  container: ChildContainer,
  diffText: string,
  filePath: string | undefined,
  theme: Theme,
  outputPad: number,
  config: DiffHighlightConfig,
): void {
  const palette = resolveDiffPalette(theme, config)
  if (!palette) return

  const neutralBgAnsi = resolveContainerBgAnsi(theme, config.fallbackBg) ?? null
  const outerBgRestore = neutralBgAnsi ?? '\x1b[49m'
  const wrapper = new Box(outputPad, 0, createFullBleedBoxBgFn(palette, neutralBgAnsi, config.fullBleed))
  wrapper.addChild(new HighlightedDiff(diffText, filePath, theme, config, palette, config.fullBleed, outerBgRestore))
  container.children[1] = wrapper
  container.invalidate?.()
}

function getThemeBgSafe(theme: Theme, token: 'toolSuccessBg' | 'toolErrorBg'): string | null {
  const getBgAnsi = (theme as Partial<Theme>).getBgAnsi
  return typeof getBgAnsi === 'function' ? getBgAnsi.call(theme, token) : null
}

function readEditBoxDiff(box: EditCallBox): string | undefined {
  const preview = box.preview
  if (!preview || typeof preview !== 'object') return undefined
  if ('error' in preview) return undefined
  if ('diff' in preview && typeof preview.diff === 'string') return preview.diff
  return undefined
}

function findEditBox(component: unknown): EditCallBox | undefined {
  let current = component
  const visited = new Set<unknown>()
  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current)
    if (isEditBoxShape(current)) return current
    if ('content' in current) {
      current = (current as { content: unknown }).content
      continue
    }
    break
  }
  return undefined
}

function isEditBoxShape(value: object): value is EditCallBox {
  return (
    'children' in value
    && Array.isArray((value as EditCallBox).children)
    && 'preview' in value
  )
}

function isNativeFallbackDiffContainer(component: unknown): component is ChildContainer {
  if (!component || typeof component !== 'object' || !('children' in component)) return false
  const children = (component as ChildContainer).children
  return Array.isArray(children) && children.length === 2 && children[0] instanceof Spacer && children[1] instanceof Text
}

function invalidateShellOnly(component: Component): void {
  // 外层壳（如 tool-icons 的 SelfShellHeader）无独立缓存时避免级联清空内部 HighlightedDiff 缓存；
  // 仅在它自身声明 invalidateCache 时刷新，否则交由 Box.invalidateCache() 触发重绘
  const shell = component as Component & { invalidateCache?: () => void }
  shell.invalidateCache?.()
}

function extractFilePath(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  if (typeof record.file_path === 'string') return record.file_path
  if (typeof record.path === 'string') return record.path
  return undefined
}

type EditPreview = { diff: string; firstChangedLine?: number } | { error: string }

type EditCallBox = Component & {
  children: Component[]
  preview?: EditPreview
  settledError?: boolean
  setBgFn?: (bgFn?: (text: string) => string) => void
  invalidateCache?: () => void
}

type ChildContainer = Component & {
  children: Component[]
}

type EditRenderState = {
  callComponent?: unknown
}
