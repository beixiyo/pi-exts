import { spawn } from 'node:child_process'
import type { AgentConfig, HookConfig } from './config'
import type { Host } from './provider'

const TIMEOUT_MS = 5000
const MAX_PENDING = 32
const MAX_PAYLOAD_BYTES = 1024 * 1024

/** 将显式订阅的 ACP 更新作为一行 JSON 发给用户配置的脚本 */
export function createUpdateHooks(agents: AgentConfig[], warn: (message: string) => void) {
  const queues = new Map(agents.map((agent) => [
    agent.id,
    (agent.hooks ?? []).map((hook) => ({
      hook,
      pending: 0,
      tail: Promise.resolve(),
      overflow: false,
    })),
  ]))
  const lifetime = new AbortController()
  let accepting = true

  function emit(data: Parameters<Host['event']>[0]) {
    if (!accepting) return
    const { agentId, cwd } = data
    const matches = queues.get(agentId)?.filter(({ hook }) => hook.events.includes(data.update.sessionUpdate))
    if (!matches?.length) return
    const input = `${JSON.stringify(data)}\n`

    if (Buffer.byteLength(input) > MAX_PAYLOAD_BYTES) {
      warn(`ACP hook for ${data.agentId} skipped an oversized update`)
      return
    }

    for (const queue of matches) {
      if (queue.pending >= MAX_PENDING) {
        if (!queue.overflow) warn(`ACP hook queue for ${data.agentId} is full; dropping updates`)
        queue.overflow = true
        continue
      }
      queue.pending++
      queue.tail = queue.tail.then(async () => {
        if (lifetime.signal.aborted) return
        const ok = await run(queue.hook, cwd, input, lifetime.signal).catch(() => false)
        if (!ok && !lifetime.signal.aborted) warn(`ACP hook for ${agentId} failed or timed out`)
      }).finally(() => {
        queue.pending--
        if (!queue.pending) queue.overflow = false
      })
    }
  }

  async function close() {
    accepting = false
    const timer = setTimeout(() => lifetime.abort(), TIMEOUT_MS)
    try {
      await Promise.all([...queues.values()].flatMap((agent) => agent.map((queue) => queue.tail)))
    }
    finally {
      clearTimeout(timer)
    }
  }

  return { emit, close }
}

function run(hook: HookConfig, cwd: string, input: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32'
    const child = spawn(hook.command, hook.args, { cwd, detached: grouped, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
    child.stdin.on('error', () => {})
    function done(ok: boolean) {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      resolve(ok)
    }
    function kill() {
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      }
      catch { /* 脚本可能已经退出。 */ }
      child.stdin.destroy()
      done(false)
    }
    const timer = setTimeout(kill, TIMEOUT_MS)
    signal.addEventListener('abort', kill, { once: true })
    child.once('error', () => done(false))
    child.once('close', (code) => done(code === 0))
    child.stdin.end(input)
  })
}
