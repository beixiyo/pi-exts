import type { ExtensionContext, SessionStartEvent } from '@earendil-works/pi-coding-agent'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'

// /reload 重建扩展但复用 SessionManager；只有重新打开会话才允许被拒的窗口再次争取调度权
const disabledKey = Symbol.for('@jl-org/pi-exts/schedule/disabled-managers')
const globals = globalThis as typeof globalThis & { [disabledKey]?: WeakSet<SessionReader> }
const disabled = globals[disabledKey] ??= new WeakSet<SessionReader>()

/** 每次打开会话只尝试一次。锁与会话文件同目录，不依赖当前项目或 Pi 配置目录 */
export function acquireSessionLock(manager: SessionReader, reason: SessionStartEvent['reason']): SessionLock | undefined {
  const file = manager.getSessionFile()
  if (!file) return { isOwner: () => true, release() {} }
  if (reason === 'reload' && disabled.has(manager)) return

  const dir = dirname(existsSync(file) ? realpathSync(file) : file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const key = createHash('sha256').update(manager.getSessionId()).digest('hex')
  const marker = join(dir, `.schedule-${key}.pid`)
  const lock = tryAcquire(marker)
  if (!lock) disabled.add(manager)
  else disabled.delete(manager)
  return lock
}

function tryAcquire(marker: string): SessionLock | undefined {
  // 短锁仅保护检查、回收与创建。长时间休眠会让心跳超时，不能据此抢占仍存活的调度进程
  let unlock: () => void
  try {
    unlock = lockfile.lockSync(marker, { realpath: false })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return
    throw error
  }

  const token = `${process.pid}:${randomUUID()}`
  try {
    const previous = readMarker(marker)
    if (previous !== undefined) {
      if (ownerIsAlive(previous)) return
      unlinkSync(marker)
    }
    writeFileSync(marker, token, { flag: 'wx', mode: 0o600 })
  }
  finally {
    unlock()
  }

  const isOwner = () => readMarker(marker) === token
  return {
    isOwner,
    release() {
      if (isOwner()) unlinkSync(marker)
    },
  }
}

function ownerIsAlive(token: string): boolean {
  // 短锁内看到空文件表示上次进程在独占创建后、写入前退出了
  if (token === '') return false
  const ownerPid = Number(token.split(':', 1)[0])
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) throw new Error('Invalid schedule lock')
  try {
    process.kill(ownerPid, 0)
    return true
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function readMarker(marker: string): string | undefined {
  try {
    return readFileSync(marker, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

type SessionReader = Pick<ExtensionContext['sessionManager'], 'getSessionFile' | 'getSessionId'>

export interface SessionLock {
  /** 写入前确认持有的仍是本次打开会话时取得的锁 */
  isOwner(): boolean
  /** 只移除自己的占用标记，可重复调用 */
  release(): void
}
