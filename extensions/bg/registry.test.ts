import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from './config'
import { pruneLogs } from './logs'
import * as shell from './process'
import { type Task, TaskRegistry } from './registry'

let root: string
let cwd: string
let registry: TaskRegistry
const canCheck = vi.fn(() => true)
const complete = vi.fn<(tasks: Task[], source: 'user' | 'agent' | 'context') => void>()

function createRegistry(maxLogBytes = 1024) {
  return new TaskRegistry({
    config: { ...loadConfig(), directory: join(root, 'cache'), maxLogBytes },
    shell: { cwd },
    changed: () => {},
    canCheck,
    check: () => {},
    completed: complete,
    warn: (message) => {
      throw new Error(message)
    },
  })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-bg-registry-'))
  cwd = mkdtempSync(join(root, 'project-'))
  complete.mockReset()
  canCheck.mockReset()
  registry = createRegistry()
})

afterEach(async () => {
  await registry.shutdown()
  vi.restoreAllMocks()
  rmSync(root, { force: true, recursive: true })
})

describe('后台进程与日志', () => {
  it('立即返回任务，退出后才能收到完整 stdout/stderr 和退出码，重跑不唤醒模型', async () => {
    const snapshots: string[] = []
    complete.mockImplementation(([task]) => {
      snapshots.push(readFileSync(task.log.file, 'utf8'))
    })
    const task = registry.start({ command: 'printf hello; printf error >&2; exit 17', source: 'agent' })
    expect(task.state.status).toBe('running')
    expect(existsSync(join(cwd, '.pi'))).toBe(false)
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1))
    expect(snapshots[0]).toContain('hello')
    expect(snapshots[0]).toContain('error')
    expect(task.state).toMatchObject({ status: 'failed', exitCode: 17, visibility: 'unread' })
    const repeated = registry.rerun(task)
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2))
    expect(repeated.id).not.toBe(task.id)
    expect(repeated.log.file).not.toBe(task.log.file)
    expect(complete.mock.calls.map(([, source]) => source)).toEqual(['agent', 'user'])
  })

  it('多次滚动后仍能读到最后一行，日志保留原文，显示过滤终端控制序列', async () => {
    const command = `node -e 'process.stdout.write("中".repeat(200000)); console.log("\\nlast\\n\\x1b[31m完成\\x1b[0m")'`
    const task = registry.start({ command, source: 'user' })
    await vi.waitFor(() => expect(task.state.status).toBe('completed'))
    expect(statSync(task.log.file).size).toBeLessThanOrEqual(1024)
    expect(readFileSync(task.log.file, 'utf8')).toContain('\x1b[31m完成')
    expect(await task.log.tail(2)).toEqual({ text: 'last\n完成', truncated: true })
  })

  it('日志不可写时终止进程且只报一次失败，不把执行结果误报为成功', async () => {
    const task = registry.start({ command: `node -e 'console.log("ready"); setInterval(() => {}, 1000)'`, source: 'agent' })
    renameSync(task.log.file, join(root, 'original.log'))
    mkdirSync(task.log.file)
    await vi.waitFor(() => expect(task.state).toMatchObject({ status: 'failed', reason: expect.stringMatching(/EISDIR|EPERM/) }), { timeout: 4000 })
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform === 'win32')('手动停止会给服务清理资源的机会，保留退出时写出的最后一行', async () => {
    const task = registry.start({
      command: `exec node -e 'process.on("SIGTERM", () => { console.log("cleanup"); process.exit(0) }); console.log("ready"); setInterval(() => {}, 1000)'`,
      source: 'user',
    })
    await vi.waitFor(() => expect(readFileSync(task.log.file, 'utf8')).toContain('ready'), { timeout: 3000 })
    await registry.stop(task)
    expect(task.state.status).toBe('stopped')
    expect((await task.log.tail(1)).text).toBe('cleanup')
  })

  it('用户停止模型任务仍通知模型；模型主动停止不重复通知', async () => {
    const command = `node -e 'setInterval(() => {}, 1000)'`
    const userStopped = registry.start({ command, source: 'agent' })
    await registry.stop(userStopped)
    expect(userStopped.state).toMatchObject({ status: 'stopped', agentSeen: true })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(complete.mock.calls[0]![0]).toEqual([userStopped])
    complete.mockClear()

    const agentStopped = registry.start({ command, source: 'agent' })
    await registry.stop(agentStopped, { agentInitiated: true })
    expect(agentStopped.state).toMatchObject({ status: 'stopped', agentSeen: true })
    expect(complete).not.toHaveBeenCalled()
  })

  it('超时按失败处理，手动停止按已停止处理；两者只通知一次', async () => {
    const command = `node -e 'setInterval(() => {}, 1000)'`
    expect(() => registry.start({ command, source: 'agent', timeoutSeconds: 0 })).toThrow('Timeout')
    const timed = registry.start({ command, source: 'agent', timeoutSeconds: 1 })
    const manual = registry.start({ command, source: 'agent' })
    await Promise.all([registry.stop(manual), registry.stop(manual)])
    expect(manual.state.status).toBe('stopped')
    await vi.waitFor(() => expect(timed.state).toMatchObject({ status: 'failed', reason: 'Timed out after 1s' }), { timeout: 4000 })
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it.skipIf(process.platform === 'win32')('关闭会话时强制清理忽略 SIGTERM 的子进程，不再发通知或接收任务', async () => {
    const task = registry.start({
      command: `node -e 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000)' & wait`,
      source: 'agent',
    })
    await vi.waitFor(() => expect(readFileSync(task.log.file, 'utf8')).toMatch(/^\d+/))
    const childId = Number(readFileSync(task.log.file, 'utf8'))
    const closing = registry.shutdown()
    expect(() => registry.start({ command: 'true', source: 'user' })).toThrow('shutting down')
    await Promise.all([closing, registry.shutdown()])
    await vi.waitFor(() => expect(() => process.kill(childId, 0)).toThrow())
    expect(complete).not.toHaveBeenCalled()
    expect(registry.list()).toEqual([])
  })

  it('同目录其他窗口看不到任务，查看运行中任务不提前清除未读，清理只影响历史记录', async () => {
    const task = registry.start({ command: 'printf ready', source: 'user' })
    registry.markSeen(task)
    expect(registry.clear()).toBe(0)
    const other = createRegistry()
    expect(() => other.resolve(task.id)).toThrow('Unknown')
    await other.shutdown()
    await vi.waitFor(() => expect(task.state).toMatchObject({ status: 'completed', visibility: 'unread' }))
    registry.markSeen(task)
    expect(task.state).toMatchObject({ visibility: 'read' })
    expect(registry.clear()).toBe(1)
    expect(await task.log.tail(1)).toEqual({ text: 'ready', truncated: false })
  })

  it('未发结果不挤占历史名额，读日志和通知后按结束顺序收回到最近 100 条', async () => {
    vi.spyOn(shell, 'runShell').mockImplementation(async ({ log }) => {
      log.stream.end()
      return { exitCode: 0, signal: null }
    })
    canCheck.mockReturnValue(false)
    const tasks = Array.from({ length: 102 }, () => registry.start({ command: 'true', source: 'agent' }))
    const manual = registry.start({ command: 'true', source: 'user' })
    await vi.waitFor(() => expect(manual.state.status).toBe('completed'))
    expect(registry.list()).toContain(manual)
    expect(complete.mock.calls.map(([, source]) => source)).toEqual(['user'])

    for (const task of tasks.slice(0, 100)) registry.markAgentSeen(task)
    expect(registry.list()).toHaveLength(102)
    expect(() => registry.resolve(tasks[0].id)).toThrow('Unknown')
    canCheck.mockReturnValue(true)
    registry.flushNotifications()
    expect(complete.mock.calls[1][0]).toEqual(tasks.slice(100))
    expect(registry.list()).toHaveLength(100)
    expect(registry.list().at(-1)).toBe(tasks[3])
    expect(registry.list()[0]).toBe(manual)
  })

  it('只清理超过七天且所属进程已退出的日志，保留活跃窗口、近期日志和无关文件', async () => {
    const old = new Date(Date.now() - 8 * 86400_000)
    const files = [`2147483647-${randomUUID()}.log`, `${process.pid}-${randomUUID()}.log`, 'other.log', `2147483647-${randomUUID()}.log`].map((name) =>
      join(root, name)
    )
    for (const file of files) writeFileSync(file, 'log')
    for (const file of files.slice(0, 3)) utimesSync(file, old, old)
    await pruneLogs({ ...loadConfig(), directory: root, ttlDays: 7 })
    expect(files.map((file) => existsSync(file))).toEqual([false, true, true, true])
  })
})
