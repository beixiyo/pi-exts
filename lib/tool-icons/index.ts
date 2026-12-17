import type { Theme } from '@earendil-works/pi-coding-agent'
import { readExtensionConfig } from '../settings'
import rawDirectories from './data/directories.json'
import rawExtensions from './data/extensions.json'
import rawFiles from './data/files.json'
import rawFiletypes from './data/filetypes.json'
import rawUi from './data/ui.json'

const ui = loadDict(rawUi)
const extensions = loadDict(rawExtensions)
const filetypes = loadDict(rawFiletypes)
const { exact: fileIcons, lower: fileIconsLower } = loadRules(rawFiles)
const { exact: dirIcons } = loadRules(rawDirectories)

const terminalIcon = ui.terminal!
const fileIcon = ui.new_file!
const searchIcon = ui.find_text!
const folderIcon = ui.folder!
const linkIcon = ui.link!
const defaultToolIcon = ui.tools!

const ansiColors: Record<string, string> = {
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  purple: '95',
  orange: '38;5;208',
}

const tools: Record<string, ToolIcon> = {
  sh: terminalIcon,
  bash: terminalIcon,
  powershell: terminalIcon,
  shell: terminalIcon,
  execute: terminalIcon,
  run_command: terminalIcon,
  read: fileIcon,
  write: fileIcon,
  edit: fileIcon,
  delete: fileIcon,
  move: fileIcon,
  find: searchIcon,
  grep: searchIcon,
  search: searchIcon,
  tool_search: searchIcon,
  ls: folderIcon,
  fetch: linkIcon,
  ask_user: { glyph: '?', color: 'cyan' },
  think: defaultToolIcon,
  mode: defaultToolIcon,
  tool: defaultToolIcon,
}
const fileTools = new Set(['read', 'write', 'edit', 'delete', 'move'])
const setupBuiltins = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'source', '.', 'set', 'ulimit', 'umask', 'true'])

const commands = {
  node: 'js',
  nodejs: 'js',
  bun: 'bun',
  bunx: 'bun',
  pnpm: 'pnpm',
  pnpx: 'pnpm',
  npm: 'npm',
  npx: 'npm',
  corepack: 'npm',
  yarn: 'yarn',
  yarnpkg: 'yarn',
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
  git: 'git',
  gh: 'github',
  docker: 'docker',
  podman: 'docker',
  vite: 'vite',
  vitest: 'vitest',
  playwright: 'playwright',
  biome: 'biome',
  turbo: 'turbo',
  eslint: 'eslint',
  prettier: 'prettier',
  wrangler: 'wrangler',
  prisma: 'prisma',
  jest: 'jest',
  make: 'make',
  cmake: 'make',
  just: 'just',
  tmux: 'tmux',
} as const

// 非扩展名命令图标全部从 vv-icons 的 files.json / directories.json 解析
const commandGlyphs: Partial<Record<CommandIconKey, ToolIcon>> = {
  github: { glyph: dirIcons['.github']!.glyph, color: 'white' },
  git: dirIcons['.git'],
  docker: fileIcons.Dockerfile,
  bun: fileIcons['bun.lock'],
  pnpm: fileIcons['pnpm-lock.yaml'],
  npm: fileIcons['.npmrc'],
  yarn: fileIcons['.yarnrc'],
  vite: fileIcons['vite.config.ts'],
  vitest: fileIcons['vitest.config.ts'],
  playwright: fileIcons['playwright.config.ts'],
  biome: fileIcons['biome.json'],
  turbo: fileIcons['turbo.json'],
  eslint: fileIcons['eslint.config.ts'],
  prettier: fileIcons['prettier.config.ts'],
  wrangler: fileIcons['wrangler.toml'],
  prisma: fileIcons['prisma.config.ts'],
  jest: fileIcons['jest.config.ts'],
  make: fileIcons.Makefile,
  just: fileIcons.justfile,
  tmux: fileIcons['tmux.conf'],
}

/**
 * 展开 brace 规则：`a.{b,c}` -> `['a.b', 'a.c']`，`.env{,.local}` -> `['.env', '.env.local']`
 * 与 vv-icons.nvim/lua/vv-icons/loader.lua 的 expand_braces 保持一致
 */
export function expandBraces(pattern: string): string[] {
  const openIdx = pattern.indexOf('{')
  if (openIdx === -1) return [pattern]

  let depth = 1
  let closeIdx = -1
  for (let i = openIdx + 1; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        closeIdx = i
        break
      }
    }
  }
  if (closeIdx === -1) return [pattern]

  const prefix = pattern.slice(0, openIdx)
  const suffix = pattern.slice(closeIdx + 1)
  const body = pattern.slice(openIdx + 1, closeIdx)

  const alts: string[] = []
  let buf = ''
  let innerDepth = 0
  for (const ch of body) {
    if (ch === ',' && innerDepth === 0) {
      alts.push(buf)
      buf = ''
      continue
    }
    if (ch === '{') innerDepth++
    if (ch === '}') innerDepth--
    buf += ch
  }
  alts.push(buf)

  const out: string[] = []
  for (const alt of alts) {
    for (const tail of expandBraces(suffix)) {
      out.push(prefix + alt + tail)
    }
  }
  return out
}

function loadDict(raw: Record<string, RawIconEntry>): Record<string, ToolIcon> {
  const out: Record<string, ToolIcon> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (entry.glyph) {
      out[key] = { glyph: entry.glyph, color: entry.color ?? 'grey' }
    }
  }
  return out
}

function loadRules(raw: readonly RawRuleEntry[]): { exact: Record<string, ToolIcon>; lower: Record<string, ToolIcon> } {
  const exact: Record<string, ToolIcon> = {}
  const lower: Record<string, ToolIcon> = {}
  // 列表头优先：倒序遍历使靠前的规则覆盖靠后的同名项
  for (let i = raw.length - 1; i >= 0; i--) {
    const entry = raw[i]!
    if (!entry.match || !entry.glyph) continue
    const icon: ToolIcon = { glyph: entry.glyph, color: entry.color ?? 'grey' }
    for (const literal of expandBraces(entry.match)) {
      exact[literal] = icon
      lower[literal.toLowerCase()] = icon
    }
  }
  return { exact, lower }
}

const diagnosticIcons: Record<string, ToolIcon> = {
  // 同步自 vv-icons.nvim/lua/vv-icons/diagnostics.lua
  diagnostics: { glyph: '', color: 'orange' },
  error: { glyph: '󰅙', color: 'red' },
  warn: { glyph: '', color: 'yellow' },
  hint: { glyph: '', color: 'cyan' },
  info: { glyph: '', color: 'blue' },
}

/** 图标只装饰文本；终端没有 Nerd Font 时可关闭 */
export function toolIconsEnabled(): boolean {
  return readExtensionConfig('toolIcons')?.enabled !== false
}

/** 从 vv-icons 的 ui.json 查询通用界面图标（如 fold_open、fold_closed、code） */
export function uiIcon(key: string): ToolIcon | undefined {
  return Object.hasOwn(ui, key) ? ui[key] : undefined
}

/** 从 vv-icons 的 diagnostics.lua 查询提示/诊断图标（如 hint、error、warn、info） */
export function diagnosticIcon(key: 'diagnostics' | 'error' | 'warn' | 'hint' | 'info'): ToolIcon {
  return diagnosticIcons[key]!
}

/** 先按扩展名查图标，未命中时按 vv-icons 的 filetype 查找 */
export function paintCodeLanguageIcon(language: string): string | undefined {
  const key = language.toLowerCase()
  const icon = Object.hasOwn(extensions, key) ? extensions[key] : Object.hasOwn(filetypes, key) ? filetypes[key] : undefined
  return icon && (paintIconColor(icon) ?? icon.glyph)
}

/** 从命令的首个实际可执行名推断图标（自动剥离注释、cd/export 等前置环境准备与内联变量），不解析参数或执行命令 */
export function commandIconKey(command: string | undefined): CommandIconKey | undefined {
  if (!command) return
  for (const statement of splitShellStatements(command)) {
    const executable = extractStatementExecutable(statement)
    if (!executable) continue
    if (setupBuiltins.has(executable)) continue
    if (/^(?:python|pypy|pip)(?:[23](?:\.\d+)?)$/.test(executable)) return 'py'
    if (Object.hasOwn(commands, executable)) return commands[executable as keyof typeof commands]
    return undefined
  }
}

/** 按引号外的换行、分号与 && 切分顶层语句，跳过 # 注释行 */
function splitShellStatements(input: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '\'' | '"' | null = null

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote === '\'') {
      current += ch
      if (ch === '\'') quote = null
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < input.length) {
        current += input[++i]!
      }
      else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      current += ch + input[++i]!
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '#' && (!current.trim() || /\s$/.test(current))) {
      while (i + 1 < input.length && input[i + 1] !== '\n') i++
      continue
    }
    if (ch === '\n' || ch === ';') {
      if (current.trim()) out.push(current)
      current = ''
      continue
    }
    if (ch === '&' && input[i + 1] === '&') {
      if (current.trim()) out.push(current)
      current = ''
      i++
      continue
    }
    current += ch
  }

  if (current.trim()) out.push(current)
  return out
}

/** 提取单条语句的首个可执行文件名，跳过前导 KEY=VAL 与 env 包装 */
function extractStatementExecutable(statement: string): string | undefined {
  let i = 0
  let inEnvCmd = false

  while (i < statement.length) {
    while (i < statement.length && /\s/.test(statement[i]!)) i++
    if (i >= statement.length) return undefined

    const head = statement[i]!
    if (head === '|' || head === '>' || head === '<' || head === '&' || head === '(' || head === ')' || head === '`' || head === '$') {
      return undefined
    }

    let word = ''
    let unquotedPrefix = ''
    let sawQuote = false

    while (i < statement.length) {
      const ch = statement[i]!
      if (/\s|[|&;<>()`$]/.test(ch)) break
      if (ch === '\'') {
        sawQuote = true
        i++
        while (i < statement.length && statement[i] !== '\'') word += statement[i++]!
        if (i < statement.length) i++
        continue
      }
      if (ch === '"') {
        sawQuote = true
        i++
        while (i < statement.length && statement[i] !== '"') {
          if (statement[i] === '\\' && i + 1 < statement.length) i++
          word += statement[i++]!
        }
        if (i < statement.length) i++
        continue
      }
      if (ch === '\\' && i + 1 < statement.length) {
        i++
        const next = statement[i++]!
        word += next
        if (!sawQuote) unquotedPrefix += next
        continue
      }
      word += ch
      if (!sawQuote) unquotedPrefix += ch
      i++
    }

    if (!word) return undefined
    if (/^[A-Za-z_]\w*=/.test(unquotedPrefix)) continue
    if (inEnvCmd && word.startsWith('-')) continue

    const executable = word.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, '')
    if (!executable) return undefined
    if (!inEnvCmd && executable === 'env') {
      inEnvCmd = true
      continue
    }
    return executable
  }

  return undefined
}

/** 从工具入参取命令；不持久化原始入参 */
export function toolCommand(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' ? command : undefined
}

/** Shell 根据明确识别的可执行名选图标，文件操作优先匹配 vv-icons files.json 再回退扩展名 */
export function toolIcon(name: string, path?: string, command?: CommandIconKey): ToolIcon | undefined {
  const key = name.toLowerCase()
  const mcp = key.startsWith('mcp__')
  const tool = mcp ? key.split('__').at(-1)! : key
  const icon = Object.hasOwn(tools, tool) ? tools[tool] : undefined

  if (icon === terminalIcon) {
    if (command && Object.hasOwn(commandGlyphs, command)) return commandGlyphs[command] ?? icon
    return command && Object.hasOwn(extensions, command) ? extensions[command] : icon
  }

  if (path && (fileTools.has(tool) || tool === 'tool' || mcp)) {
    const rawBasename = path.split(/[\\/]/).at(-1)!
    if (Object.hasOwn(fileIcons, rawBasename)) return fileIcons[rawBasename]
    const basename = rawBasename.toLowerCase()
    if (Object.hasOwn(fileIconsLower, basename)) return fileIconsLower[basename]
    const segments = basename.split('.')
    for (let i = 1; i < segments.length; i++) {
      const ext = segments.slice(i).join('.')
      if (Object.hasOwn(extensions, ext)) return extensions[ext]
    }
  }
  return icon ?? (mcp ? defaultToolIcon : undefined)
}

/** 彩色字形按 vv-icons 的分类着色；中性色跟随主题，避免浅色背景上的白字 */
export function paintToolIcon(theme: Theme, icon: ToolIcon): string {
  return paintIconColor(icon) ?? theme.fg(icon.color === 'white' ? 'text' : 'muted', icon.glyph)
}

function paintIconColor(icon: ToolIcon): string | undefined {
  const color = Object.hasOwn(ansiColors, icon.color) ? ansiColors[icon.color] : undefined
  return color ? `\x1b[${color}m${icon.glyph}\x1b[39m` : undefined
}

/** 原生文件工具入参只读取显式路径 */
export function toolPath(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return
  const fields = args as Record<string, unknown>
  return [fields.path, fields.filePath, fields.file_path].find((value): value is string => typeof value === 'string' && value.length > 0)
}

/** 可安全写入工具快照的命令分类，不包含命令或参数 */
export type CommandIconKey = typeof commands[keyof typeof commands]

interface RawIconEntry {
  glyph?: string
  open_glyph?: string
  color?: string
}

interface RawRuleEntry extends RawIconEntry {
  match?: string
}

export interface ToolIcon {
  glyph: string
  color: string
}
