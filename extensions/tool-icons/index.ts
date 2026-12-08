import type { CodemodeToolDetails, ExtensionAPI, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent'
import { type Component, Text, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import { commandIconKey, paintToolIcon, toolCommand, toolIcon, toolIconsEnabled, toolPath } from '../../lib/tool-icons'
import { decorateCodeBlocks } from './code-blocks'

const codemodeSummary = Symbol('codemodeSummary')
const maxCodemodeIcons = 6

/** 只装饰工具标题和回复里的代码块，不接管执行或修改消息原文 */
export default function(pi: ExtensionAPI) {
  if (!toolIconsEnabled()) return

  pi.registerToolRenderer(iconRenderer)
  pi.registerMarkdownTransformer(decorateCodeBlocks, { messageTypes: ['assistant'] })
}

function iconRenderer(name: string, next: () => ToolRenderers | undefined): ToolRenderers | undefined {
  const original = next()
  if (name === 'codemode') return codemodeRenderer(original)
  if (!toolIcon(name)) return original
  const selfShell = original?.renderShell === 'self'
  return {
    ...original,
    renderCall(args, theme, context) {
      const previous = context.lastComponent
      const inner = original?.renderCall?.(args, theme, {
        ...context,
        lastComponent: previous instanceof IconHeader || previous instanceof SelfShellHeader ? previous.content : previous,
      }) ?? new Text(fallbackTitle(name, theme.bold.bind(theme), original?.renderResult ? undefined : args), 0, 0)
      const command = commandIconKey(toolCommand(args))
      const icon = toolIcon(name, toolPath(args), command)!
      const shellMode: ShellMode = name === 'bash' || name === 'powershell'
        ? (command ? 'strip' : 'sh')
        : 'none'
      const prefix = paintToolIcon(theme, icon) + ' '
      if (selfShell && original?.renderCall) {
        return isChildBox(inner) ? new SelfShellHeader(inner, prefix, shellMode) : inner
      }
      return new IconHeader(inner, prefix, shellMode)
    },
  }
}

function codemodeRenderer(original: ToolRenderers | undefined): ToolRenderers | undefined {
  const { renderCall, renderResult } = original ?? {}
  if (!renderCall || !renderResult) return original

  return {
    ...original,
    renderCall(args, theme, context) {
      const previous = context.lastComponent
      const inner = renderCall(args, theme, {
        ...context,
        lastComponent: previous instanceof CodemodeHeader ? previous.content : previous,
      })
      return new CodemodeHeader(inner, context.state)
    },
    renderResult(result, options, theme, context) {
      context.state[codemodeSummary] = formatCodemodeSummary(result.details, theme)
      return renderResult(result, options, theme, context)
    },
  }
}

function formatCodemodeSummary(details: CodemodeToolDetails | undefined, theme: Theme): string {
  const calls = details?.calls
  if (!Array.isArray(calls)) return ''

  const glyphs = new Set<string>()
  const items: string[] = []
  for (const call of calls) {
    const name = call?.name
    if (typeof name !== 'string' || !name) continue
    const icon = toolIcon(name) ?? toolIcon('tool')!
    if (glyphs.has(icon.glyph)) continue
    if (items.length === maxCodemodeIcons) {
      items.push(theme.fg('muted', '...'))
      break
    }
    glyphs.add(icon.glyph)
    items.push(paintToolIcon(theme, icon))
  }
  return items.length ? `  ${items.join(' ')}` : ''
}

// Pi 先构建标题，再更新结果；绘制时读取行内共享状态，当前帧就能显示最新摘要
class CodemodeHeader implements Component {
  constructor(readonly content: Component, private readonly state: CodemodeRenderState) {}

  render(width: number): readonly string[] {
    const lines = this.content.render(width)
    const summary = this.state[codemodeSummary]
    if (!summary || !lines[0]) return lines

    const title = lines[0].trimEnd()
    if (visibleWidth(title + summary) > width) return lines
    return [title + summary, ...lines.slice(1)]
  }

  handleMouse(event: TuiMouseEvent) {
    return this.content.handleMouse?.(event)
  }

  invalidate() {
    this.content.invalidate()
  }
}

function fallbackTitle(name: string, bold: (value: string) => string, args: unknown) {
  const json = args === undefined ? undefined : JSON.stringify(args, null, 2)
  return bold(name.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')) + (json ? `\n\n${json}` : '')
}

function isChildBox(component: unknown): component is ChildBox {
  return component !== null && typeof component === 'object' && 'children' in component && Array.isArray((component as ChildBox).children)
}

// renderShell: 'self' 的组件（如内置 edit 的 Box）自带背景与上下 padding，不能在外部套 IconHeader；
// 且 renderResult 会就地重建 children，因此必须在每次渲染前把首行子组件包上图标并刷新 Box 缓存
class SelfShellHeader implements Component {
  constructor(
    readonly content: ChildBox,
    private readonly prefix: string,
    private readonly shell: ShellMode,
  ) {}

  render(width: number): readonly string[] {
    const first = this.content.children[0]
    if (first && !(first instanceof IconHeader)) {
      this.content.children[0] = new IconHeader(first, this.prefix, this.shell)
      this.content.invalidate()
    }
    else if (first instanceof IconHeader && !first.matches(this.prefix, this.shell)) {
      this.content.children[0] = new IconHeader(first.content, this.prefix, this.shell)
      this.content.invalidate()
    }
    return this.content.render(width)
  }

  handleMouse(event: TuiMouseEvent) {
    return this.content.handleMouse?.(event)
  }

  invalidate() {
    this.content.invalidate()
  }
}

// 把上一帧的原始组件还给下游，保留原生渲染器的缓存和状态
class IconHeader implements Component {
  private readonly indent: number
  private readonly extra: number

  constructor(readonly content: Component, private readonly prefix: string, private readonly shell: ShellMode) {
    this.indent = visibleWidth(prefix)
    // 未识别具体命令时把原生 `$ ` 换成 `sh `（多一列），识别出具体命令时直接去掉 `$ `（与 ACP 保持一致）
    this.extra = Number(shell === 'sh')
  }

  matches(prefix: string, shell: ShellMode): boolean {
    return this.prefix === prefix && this.shell === shell
  }

  render(width: number): readonly string[] {
    const bodyWidth = width - this.indent - this.extra
    if (bodyWidth <= 0) return this.content.render(width)
    return this.content.render(bodyWidth).map((line, index) => {
      if (index !== 0) return ' '.repeat(this.indent) + line
      const heading = this.shell === 'none'
        ? line
        : line.replace(/^((?:\x1b\[[\d;]*m)*)(?:\$|PS>) /, this.shell === 'sh' ? '$1sh ' : '$1')
      return this.prefix + heading
    })
  }

  handleMouse(event: TuiMouseEvent) {
    const bodyWidth = event.width - this.indent - this.extra
    if (bodyWidth <= 0) return this.content.handleMouse?.(event)
    if (event.x < this.indent) return
    return this.content.handleMouse?.({ ...event, x: event.x - this.indent, width: bodyWidth })
  }

  invalidate() {
    this.content.invalidate()
  }
}

type ShellMode = 'none' | 'sh' | 'strip'
type CodemodeRenderState = { [codemodeSummary]?: string }
type ChildBox = Component & { children: Component[] }
