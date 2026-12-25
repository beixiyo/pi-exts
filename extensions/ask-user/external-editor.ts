/** 外部编辑器调用：复用 Pi 设置解析编辑器命令、跨平台安全参数切分并异步拉起编辑 */
import { getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNum } from '../../lib/is'

/** 按与 Pi 核心一致的规则与信任边界解析外部编辑器命令 */
export function resolveExternalEditorCommand(options?: ExternalEditorSettingsOptions): string {
  const settings = SettingsManager.create(
    options?.cwd ?? process.cwd(),
    getAgentDir(),
    { projectTrusted: options?.projectTrusted ?? false },
  )
  return settings.getExternalEditorCommand()
}

/**
 * 切分编辑器命令与参数
 *
 * - POSIX：支持单/双引号、引号外反斜杠转义、双引号内 \" 与 \\ 转义、保留显式空参数 ""
 * - Windows：支持双引号与 \" 转义，保留路径反斜杠，不把单引号当路径引号
 * - 未闭合引号明确报错而非静默截断
 */
export function splitEditorCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): SplitCommandResult {
  const args: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | '\'' | undefined
  const isWin = platform === 'win32'

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!

    if (isWin) {
      if (ch === '\\') {
        let count = 1
        while (i + count < command.length && command[i + count] === '\\') count++
        if (command[i + count] === '"') {
          current += '\\'.repeat(Math.floor(count / 2))
          hasToken = true
          if (count % 2 === 1) {
            current += '"'
            i += count
          }
          else {
            i += count - 1
          }
          continue
        }
        current += '\\'.repeat(count)
        hasToken = true
        i += count - 1
        continue
      }
      if (ch === '"') {
        quote = quote === '"' ? undefined : '"'
        hasToken = true
        continue
      }
      if (!quote && /\s/.test(ch)) {
        if (hasToken) {
          args.push(current)
          current = ''
          hasToken = false
        }
        continue
      }
      current += ch
      hasToken = true
      continue
    }

    if (quote === '\'') {
      if (ch === '\'') quote = undefined
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]!
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next
          i++
          continue
        }
      }
      if (ch === '"') quote = undefined
      else current += ch
      continue
    }
    if (ch === '\\') {
      if (i + 1 < command.length) {
        current += command[++i]!
        hasToken = true
      }
      else {
        current += '\\'
        hasToken = true
      }
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (quote) {
    return { ok: false, message: `Unclosed quote in external editor command: ${command}` }
  }
  if (hasToken) args.push(current)
  if (args.length === 0 || !args[0]) {
    return { ok: false, message: 'External editor command is empty; answer unchanged' }
  }
  return { ok: true, args }
}

/** 为 Windows cmd.exe 包装单个参数，保留空格、引号及元字符 */
function quoteForCmd(arg: string): string {
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
    .replace(/([&|<>^%!])/g, '^$1')
  return `"${escaped}"`
}

/** 构造通过 Windows cmd.exe /d /s /c 执行的 spawn 参数（保留带空格路径与参数边界） */
export function buildCmdWrapperSpawnSpec(editor: string, editorArgs: readonly string[], filePath: string): ExternalEditorSpawnSpec {
  const commandLine = [editor, ...editorArgs, filePath].map(quoteForCmd).join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  }
}

/**
 * 构造跨平台 spawn 参数
 *
 * Windows 上普通 .exe 直接使用 shell: false 保持完整 argv 边界；
 * 对 .cmd/.bat 批处理包装器通过 cmd.exe /d /s /c + windowsVerbatimArguments 启动
 */
export function buildExternalEditorSpawnSpec(
  editor: string,
  editorArgs: readonly string[],
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): ExternalEditorSpawnSpec {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(editor)) {
    return buildCmdWrapperSpawnSpec(editor, editorArgs, filePath)
  }
  return { command: editor, args: [...editorArgs, filePath], windowsVerbatimArguments: false }
}

function runSpawn(spec: ExternalEditorSpawnSpec, cwd: string | undefined): Promise<{ exit: number | NodeJS.Signals | null; errorCode?: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: { exit: number | NodeJS.Signals | null; errorCode?: string }) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const child = spawn(spec.command, spec.args, {
      cwd,
      stdio: 'inherit',
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    })
    child.on('error', (err: NodeJS.ErrnoException) => finish({ exit: null, errorCode: err.code }))
    child.on('close', (code, signal) => finish({ exit: code ?? signal }))
  })
}

/**
 * 将草稿写入临时文件并拉起外部编辑器，退出后读回内容
 *
 * 使用异步 spawn 而非 spawnSync，避免 Windows 上父进程阻塞时与 vim/nvim 抢占控制台输入
 */
export async function editInExternalEditor(options: ExternalEditorOptions): Promise<ExternalEditorResult> {
  const parsed = splitEditorCommand(options.command)
  if (!parsed.ok) return { status: 'failed', message: parsed.message }
  const [editor, ...editorArgs] = parsed.args

  let directory: string | undefined
  try {
    directory = mkdtempSync(join(tmpdir(), 'pi-editor-'))
    const filePath = join(directory, 'prompt.md')
    writeFileSync(filePath, options.content, 'utf-8')

    const spec = buildExternalEditorSpawnSpec(editor!, editorArgs, filePath)
    process.stdout.write(`Launching external editor: ${options.command}\nPi will resume when the editor exits.\n`)

    let result = await runSpawn(spec, options.cwd)
    // Windows 上无扩展名命令（如 code -> code.cmd）直接 CreateProcess 会 ENOENT，回退到 cmd.exe 包装器
    if (
      result.exit === null
      && result.errorCode === 'ENOENT'
      && process.platform === 'win32'
      && !spec.windowsVerbatimArguments
      && !/\.(?:exe|com)$/i.test(editor!)
    ) {
      result = await runSpawn(buildCmdWrapperSpawnSpec(editor!, editorArgs, filePath), options.cwd)
    }
    const { exit } = result

    if (exit === null) {
      return { status: 'failed', message: `Failed to launch external editor: ${options.command}` }
    }
    if (exit !== 0) {
      return {
        status: 'failed',
        message: `External editor exited with ${isNum(exit) ? `code ${exit}` : exit}; answer unchanged`,
      }
    }
    const raw = readFileSync(filePath, 'utf-8')
    // 编辑器原样退出未修改文件时保留原始内容，避免吞掉草稿原本的末尾换行
    const content = raw === options.content
      ? options.content
      : raw.replace(/^\uFEFF/, '').replace(/\r?\n$/, '')
    return { status: 'complete', content }
  }
  catch (error) {
    return {
      status: 'failed',
      message: `External editor failed: ${error instanceof Error ? error.message : String(error)}; answer unchanged`,
    }
  }
  finally {
    try {
      if (directory) rmSync(directory, { recursive: true, force: true })
    }
    catch {
      // 清理临时目录尽力而为
    }
  }
}

export interface ExternalEditorSettingsOptions {
  /** 项目基准目录 @default process.cwd() */
  cwd?: string
  /** 是否允许读取项目级 .pi/settings.json @default false */
  projectTrusted?: boolean
}

export interface ExternalEditorOptions {
  command: string
  content: string
  cwd?: string
}

export interface ExternalEditorSpawnSpec {
  command: string
  args: string[]
  windowsVerbatimArguments: boolean
}

export type SplitCommandResult =
  | { ok: true; args: string[] }
  | { ok: false; message: string }

export type ExternalEditorResult =
  | { status: 'complete'; content: string }
  | { status: 'failed'; message: string }
