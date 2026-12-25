/**
 * Markdown 行内代码背景色块
 *
 * pi 主题没有 markdown 元素级背景 token，这里通过官方 registerMarkdownTransformer
 * 在解析前把 `code` 替换为「自定义前景 + 自定义背景」的 ANSI 串（渲染管线透传）
 * fenced 代码块内容不动（语法高亮管线接管，注入会被覆盖）
 *
 * 按消息表面（user / assistant / assistant-thinking / custom）恢复对应主题的前景与背景色，
 * 避免结尾的 \x1b[49m / \x1b[39m 掏空 UserMessageComponent 的背景或洗掉思考块前景色
 *
 * 依赖 ANSI 透传这一未文档化行为，pi 版本更新后若失效直接删除本扩展即可
 *
 * ## 配置（~/.pi/agent/settings.json 的 "@jl-org/pi-exts".mdCodeBg 键，可省略）
 *   {
 *     "@jl-org/pi-exts": {
 *       "mdCodeBg": { "enabled": true, "fg": "#42b3c2", "bg": "#313244" }
 *     }
 *   }
 */
import type { ExtensionAPI, ExtensionContext, MarkdownMessageType, Theme, ThemeBg, ThemeColor } from '@earendil-works/pi-coding-agent'
import { loadConfig, type MdCodeBgConfig } from './config'
import { isFn } from '../../lib/is'

const DEFAULT_RESET = '\x1b[39m\x1b[49m'
const FENCE_SPLIT_RE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/g

export default function(pi: ExtensionAPI) {
  const config = loadConfig()
  if (!config.enabled) return

  let currentCtx: ExtensionContext | undefined

  pi.on('session_start', (_event, ctx) => {
    currentCtx = ctx
  })

  pi.on('session_shutdown', () => {
    currentCtx = undefined
  })

  pi.registerMarkdownTransformer((markdown, context) =>
    transformInlineCode(markdown, context.messageType, config, currentCtx?.ui.theme),
  )
}

/** 将非围栏块内的行内代码替换为带自定义背景/前景的 ANSI 串，并按表面恢复外层主题色 */
export function transformInlineCode(
  markdown: string,
  messageType: MarkdownMessageType,
  style: Pick<MdCodeBgConfig, 'fg' | 'bg'>,
  theme?: Theme,
): string {
  const restore = resolveRestoreAnsi(messageType, theme)
  return markdown
    .split(FENCE_SPLIT_RE)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/`([^`\n]+)`/g, (_, code: string) => `${style.bg}${style.fg} ${code} ${restore}`),
    )
    .join('')
}

function resolveRestoreAnsi(messageType: MarkdownMessageType, theme?: Theme): string {
  if (messageType === 'user') {
    const fg = readFgAnsi(theme, 'userMessageText') ?? '\x1b[39m'
    const bg = readBgAnsi(theme, 'userMessageBg') ?? '\x1b[49m'
    return `${fg}${bg}`
  }
  if (messageType === 'assistant-thinking') {
    const fg = readFgAnsi(theme, 'thinkingText') ?? '\x1b[39m'
    return `${fg}\x1b[49m`
  }
  if (messageType === 'custom' || messageType === 'summary') {
    const fg = readFgAnsi(theme, 'customMessageText') ?? '\x1b[39m'
    const bg = readBgAnsi(theme, 'customMessageBg') ?? '\x1b[49m'
    return `${fg}${bg}`
  }
  return DEFAULT_RESET
}

function readFgAnsi(theme: Theme | undefined, token: ThemeColor): string | undefined {
  const getter = (theme as Partial<Theme> | undefined)?.getFgAnsi
  if (!isFn(getter)) return undefined
  try {
    return getter.call(theme, token) || undefined
  }
  catch {
    return undefined
  }
}

function readBgAnsi(theme: Theme | undefined, token: ThemeBg): string | undefined {
  const getter = (theme as Partial<Theme> | undefined)?.getBgAnsi
  if (!isFn(getter)) return undefined
  try {
    return getter.call(theme, token) || undefined
  }
  catch {
    return undefined
  }
}
