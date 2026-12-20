import { getShellConfig, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import type { TaskLog } from './logs'

const WINDOWS = process.platform === 'win32'
const GRACE_MS = 750
const children = new Set<ChildProcess>()

function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return
  if (WINDOWS) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    const result = spawnSync(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 2000,
    })
    if (result.status !== 0) child.kill('SIGKILL')
    return
  }
  try {
    process.kill(-child.pid, signal)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

// 非正常同步退出时不能再等待异步 session_shutdown
function killOnExit() {
  for (const child of children) {
    try {
      signalGroup(child, 'SIGKILL')
    }
    catch { /* 继续清理其余进程组 */ }
  }
}

/** 使用 Pi 的 Shell 解析规则；单独持有进程组以便停止时先让服务自行清理，再强制终止 */
export async function runShell({ command, cwd, shellPath, shellCommandPrefix, signal, log }: ShellOptions) {
  signal.throwIfAborted()
  const config = getShellConfig(shellPath?.replace(/^~(?=[/\\])/, () => homedir()))
  const script = shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command
  const transport = config.commandTransport ?? 'argv'
  const child = spawn(config.shell, transport === 'argv' ? [...config.args, script] : config.args, {
    cwd,
    env: transport === 'env' ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: script } : process.env,
    detached: !WINDOWS,
    windowsHide: true,
    stdio: [transport === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  if (!children.size) process.once('exit', killOnExit)
  children.add(child)

  let failure: Error | undefined
  let force: NodeJS.Timeout | undefined
  const terminate = () => {
    if (force || !children.has(child)) return
    try {
      signalGroup(child, 'SIGTERM')
    }
    catch (error) {
      failure ??= error as Error
    }
    force = setTimeout(() => {
      try {
        signalGroup(child, 'SIGKILL')
      }
      catch (error) {
        failure ??= error as Error
      }
      // 脱离进程组的后代也可能持有管道。不能让它无限期阻塞会话退出
      child.stdout?.destroy()
      child.stderr?.destroy()
    }, GRACE_MS)
  }
  const fail = (error: Error) => {
    failure ??= error
    terminate()
  }
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', fail)
    child.once('close', resolve)
  })
  const flushed = finished(log.stream).catch(fail)
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('error', fail)
    stream?.pipe(log.stream, { end: false })
  }
  if (transport === 'stdin') {
    child.stdin?.on('error', fail)
    child.stdin?.end(script)
  }
  signal.addEventListener('abort', terminate, { once: true })
  const exitCode = await closed
  clearTimeout(force)
  signal.removeEventListener('abort', terminate)
  children.delete(child)
  if (!children.size) process.removeListener('exit', killOnExit)
  try {
    // shell 退出、管道关闭都不代表孙进程已退出（如忽略 SIGTERM 并重定向了输出）
    if (!WINDOWS && child.pid) signalGroup(child, 'SIGKILL')
  }
  finally {
    log.stream.end()
    await flushed
  }
  if (failure) throw failure
  return { exitCode, signal: child.signalCode }
}

interface ShellOptions {
  cwd: string
  command: string
  shellPath?: string
  shellCommandPrefix?: string
  signal: AbortSignal
  log: TaskLog
}
