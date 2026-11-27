import type { Theme } from '@earendil-works/pi-coding-agent'
import { readExtensionConfig } from '../settings'
import extensions from './data/extensions.json'

// vv-icons.nvim 的 UI 字形与配色类别，彩色字形使用终端 ANSI 调色板
const glyph = {
  terminal: { glyph: '󰆍', color: 'green' },
  file: { glyph: '󰈔', color: 'green' },
  search: { glyph: '', color: 'cyan' },
  folder: { glyph: '󰉋', color: 'yellow' },
  link: { glyph: '', color: 'cyan' },
  tool: { glyph: '', color: 'orange' },
  github: { glyph: '', color: 'white' },
  bun: { glyph: '', color: 'yellow' },
}
const ansiColors: Record<string, string> = { red: '31', green: '32', yellow: '33', blue: '34', magenta: '35', cyan: '36', purple: '95', orange: '38;5;208' }

const tools: Record<string, ToolIcon> = {
  sh: glyph.terminal,
  bash: glyph.terminal,
  powershell: glyph.terminal,
  shell: glyph.terminal,
  execute: glyph.terminal,
  run_command: glyph.terminal,
  read: glyph.file,
  write: glyph.file,
  edit: glyph.file,
  delete: glyph.file,
  move: glyph.file,
  find: glyph.search,
  grep: glyph.search,
  search: glyph.search,
  ls: glyph.folder,
  fetch: glyph.link,
  ask_user: glyph.tool,
  think: glyph.tool,
  mode: glyph.tool,
  tool: glyph.tool,
}
const fileTools = new Set(['read', 'write', 'edit', 'delete', 'move'])
const commands = {
  node: 'js',
  nodejs: 'js',
  bun: 'bun',
  deno: 'ts',
  tsx: 'ts',
  tsc: 'ts',
  'ts-node': 'ts',
  py: 'py',
  python: 'py',
  pypy: 'py',
  pip: 'py',
  pip3: 'py',
  uv: 'py',
  go: 'go',
  cargo: 'rs',
  rustc: 'rs',
  ruby: 'rb',
  php: 'php',
  lua: 'lua',
  luajit: 'lua',
  java: 'java',
  javac: 'java',
  kotlin: 'kt',
  swift: 'swift',
  dotnet: 'cs',
  perl: 'pl',
  rscript: 'r',
  dart: 'dart',
  zig: 'zig',
  elixir: 'ex',
  gh: 'github',
} as const

/** 图标只装饰文本；终端没有 Nerd Font 时可关闭两处工具图标 */
export function toolIconsEnabled(): boolean {
  return readExtensionConfig('toolIcons')?.enabled !== false
}

/** 从命令的首个可执行名推断图标，不解析参数或执行命令 */
export function commandIconKey(command: string | undefined): CommandIconKey | undefined {
  const token = /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;|&<>`$()]+))(?=\s|$|[;|&<>])/.exec(command ?? '')
  const executable = (token?.[1] ?? token?.[2] ?? token?.[3])?.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, '')
  if (!executable) return
  if (/^(?:python|pypy|pip)(?:[23](?:\.\d+)?)$/.test(executable)) return 'py'
  if (Object.hasOwn(commands, executable)) return commands[executable as keyof typeof commands]
}

/** 从工具入参取命令；不持久化原始入参 */
export function toolCommand(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' ? command : undefined
}

/** Shell 根据明确识别的可执行名选图标，其它文件操作用显式路径 */
export function toolIcon(name: string, path?: string, command?: CommandIconKey): ToolIcon | undefined {
  const key = name.toLowerCase()
  const mcp = key.startsWith('mcp__')
  const tool = mcp ? key.split('__').at(-1)! : key
  const icon = Object.hasOwn(tools, tool) ? tools[tool] : undefined

  if (icon === glyph.terminal) {
    if (command === 'github' || command === 'bun') return glyph[command]
    return command && Object.hasOwn(extensions, command) ? extensions[command] : icon
  }

  if (path && (fileTools.has(tool) || tool === 'tool' || mcp)) {
    const basename = path.split(/[\\/]/).at(-1)!.toLowerCase()
    if (basename === 'bun.lock' || basename === 'bun.lockb') return glyph.bun
    const segments = basename.split('.')
    for (let i = 1; i < segments.length; i++) {
      const ext = segments.slice(i).join('.')
      if (Object.hasOwn(extensions, ext)) return extensions[ext as keyof typeof extensions]
    }
  }
  return icon ?? (mcp ? glyph.tool : undefined)
}

/** 彩色字形按 vv-icons 的分类着色；中性色跟随主题，避免浅色背景上的白字 */
export function paintToolIcon(theme: Theme, icon: ToolIcon): string {
  const color = Object.hasOwn(ansiColors, icon.color) ? ansiColors[icon.color] : undefined
  return color ? `\x1b[${color}m${icon.glyph}\x1b[39m` : theme.fg(icon.color === 'white' ? 'text' : 'muted', icon.glyph)
}

/** 原生文件工具入参只读取显式路径 */
export function toolPath(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return
  const fields = args as Record<string, unknown>
  return [fields.path, fields.filePath, fields.file_path].find((value): value is string => typeof value === 'string' && value.length > 0)
}

/** 可安全写入工具快照的命令分类，不包含命令或参数 */
export type CommandIconKey = typeof commands[keyof typeof commands]

interface ToolIcon {
  glyph: string
  color: string
}
