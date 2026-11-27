import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { type Component, Text, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import { commandIconKey, paintToolIcon, toolCommand, toolIcon, toolIconsEnabled, toolPath } from '../../lib/tool-icons'

/** 只装饰原生工具标题；旧版 Pi 没有只读渲染入口时不接管工具 */
export default function(pi: ExtensionAPI) {
  if (toolIconsEnabled()) (pi as RendererAPI).registerToolRenderer?.(iconRenderer)
}

function iconRenderer(name: string, next: () => Renderers | undefined): Renderers | undefined {
  const original = next()
  if (!toolIcon(name) || original?.renderShell === 'self') return original
  return {
    ...original,
    renderCall(args, theme, context) {
      const previous = context.lastComponent
      const inner = original?.renderCall?.(args, theme, {
        ...context,
        lastComponent: previous instanceof IconHeader ? previous.content : previous,
      }) ?? new Text(fallbackTitle(name, theme.bold.bind(theme), original?.renderResult ? undefined : args), 0, 0)
      const icon = toolIcon(name, toolPath(args), commandIconKey(toolCommand(args)))!
      return new IconHeader(inner, paintToolIcon(theme, icon) + ' ', name === 'bash' || name === 'powershell')
    },
  }
}

function fallbackTitle(name: string, bold: (value: string) => string, args: unknown) {
  const json = args === undefined ? undefined : JSON.stringify(args, null, 2)
  return bold(name.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')) + (json ? `\n\n${json}` : '')
}

// 把上一帧的原始组件还给下游，保留原生渲染器的缓存和状态
class IconHeader implements Component {
  private readonly indent: number

  constructor(readonly content: Component, private readonly prefix: string, private readonly shell: boolean) {
    this.indent = visibleWidth(prefix)
  }

  render(width: number): string[] {
    // 原生 bash 的 `$` 比 `sh` 少一列，预留后再替换，避免窄屏越界
    const bodyWidth = width - this.indent - Number(this.shell)
    if (bodyWidth <= 0) return this.content.render(width)
    return this.content.render(bodyWidth).map((line, index) => {
      if (index !== 0) return ' '.repeat(this.indent) + line
      const heading = this.shell ? line.replace(/^((?:\x1b\[[\d;]*m)*)(?:\$|PS>) /, '$1sh ') : line
      return this.prefix + heading
    })
  }

  handleMouse(event: TuiMouseEvent) {
    const bodyWidth = event.width - this.indent - Number(this.shell)
    if (bodyWidth <= 0) return this.content.handleMouse?.(event)
    if (event.x < this.indent) return
    return this.content.handleMouse?.({ ...event, x: event.x - this.indent, width: bodyWidth })
  }

  invalidate() {
    this.content.invalidate()
  }
}

type Renderers = Pick<ToolDefinition, 'renderShell' | 'renderCall' | 'renderResult'>
type RendererAPI = ExtensionAPI & { registerToolRenderer?: (resolver: typeof iconRenderer) => void }
