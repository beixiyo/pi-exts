import type { ExtensionAPI, ToolRenderers } from '@earendil-works/pi-coding-agent'
import { type Component, Text, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import { commandIconKey, paintToolIcon, toolCommand, toolIcon, toolIconsEnabled, toolPath } from '../../lib/tool-icons'

/** 只装饰原生工具标题，不接管工具执行逻辑 */
export default function(pi: ExtensionAPI) {
  if (toolIconsEnabled()) pi.registerToolRenderer(iconRenderer)
}

function iconRenderer(name: string, next: () => ToolRenderers | undefined): ToolRenderers | undefined {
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
      const command = commandIconKey(toolCommand(args))
      const icon = toolIcon(name, toolPath(args), command)!
      const shellMode: ShellMode = name === 'bash' || name === 'powershell'
        ? (command ? 'strip' : 'sh')
        : 'none'
      return new IconHeader(inner, paintToolIcon(theme, icon) + ' ', shellMode)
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
  private readonly extra: number

  constructor(readonly content: Component, private readonly prefix: string, private readonly shell: ShellMode) {
    this.indent = visibleWidth(prefix)
    // 未识别具体命令时把原生 `$ ` 换成 `sh `（多一列），识别出具体命令时直接去掉 `$ `（与 ACP 保持一致）
    this.extra = Number(shell === 'sh')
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
