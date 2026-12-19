/**
 * 会话内按追加顺序回放所有分支。Pi 在扩展启动前就读入了 JSONL，另一个进程可能在
 * 读入后、取得调度锁前又写入了执行记录，所以持锁后需要确认磁盘上的最新状态
 */
import type { ExtensionContext, FileEntry } from '@earendil-works/pi-coding-agent'
import { parseSessionEntries } from '@earendil-works/pi-coding-agent'
import { statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import type { JobChanges, JobStatus, RunRecord, ScheduledJob, ScheduleSpec } from './types'

/** 兼容旧快照，新事件单独命名，避免被旧版本当作整份快照 */
export const SESSION_ENTRY_TYPE = 'schedule-state'
export const SESSION_CHANGE_TYPE = 'schedule-change'

const MAX_HISTORY_PER_JOB = 10

/** 任务属于会话，不随 /tree 回退，也不随 /fork 或 /clone 复制 */
export async function loadSessionJobs(manager: SessionReader): Promise<ScheduledJob[]> {
  const sessionId = manager.getSessionId()
  const allowLegacy = !manager.getHeader()?.parentSession
  const jobs = new Map<string, ScheduledJob>()

  const apply = (entry: FileEntry) => {
    if (entry.type !== 'custom' || (entry.customType !== SESSION_ENTRY_TYPE && entry.customType !== SESSION_CHANGE_TYPE)) return
    if (!entry.data || typeof entry.data !== 'object') return
    const change = entry.data as Partial<JobChanges> & { sessionId?: string }
    // 旧记录没有来源标识，不能在派生会话内把它们当作本会话的任务执行
    const belongsToSession = change.sessionId === undefined ? allowLegacy : change.sessionId === sessionId
    if (!belongsToSession) return
    if (entry.customType === SESSION_ENTRY_TYPE) {
      jobs.clear()
      for (const job of sanitizeSnapshot(entry.data)) jobs.set(job.id, job)
      return
    }
    if (Array.isArray(change.removedIds)) {
      for (const id of change.removedIds) jobs.delete(id)
    }
    if (Array.isArray(change.upserts)) {
      for (const job of sanitizeSnapshot(change.upserts)) jobs.set(job.id, job)
    }
  }

  const file = manager.getSessionFile()
  const stat = file && statSync(file, { throwIfNoEntry: false })
  if (file && stat && stat.mtimeMs >= performance.timeOrigin) {
    const handle = await open(file, 'r')
    try {
      for await (const line of handle.readLines()) {
        if (!line.includes(SESSION_CHANGE_TYPE) && !line.includes(SESSION_ENTRY_TYPE)) continue
        for (const entry of parseSessionEntries(line)) apply(entry)
      }
    }
    finally {
      await handle.close()
    }
  }
  else {
    // 未落盘的新会话、--no-session、进程启动前就已写完的会话均可直接使用 Pi 的索引
    for (const entry of manager.getEntries()) apply(entry)
  }
  return [...jobs.values()]
}

/** 深拷贝单个任务，避免外部修改污染内部状态 */
export function cloneJob(job: ScheduledJob): ScheduledJob {
  return {
    ...job,
    spec: { ...job.spec },
    history: job.history.slice(-MAX_HISTORY_PER_JOB).map((item) => ({ ...item })),
  }
}

function sanitizeSnapshot(raw: unknown): ScheduledJob[] {
  if (!raw || typeof raw !== 'object') return []
  const list = Array.isArray((raw as { jobs?: unknown }).jobs)
    ? (raw as { jobs: unknown[] }).jobs
    : Array.isArray(raw)
    ? raw
    : []

  const jobs: ScheduledJob[] = []
  for (const item of list) {
    const job = sanitizeJob(item)
    if (job) jobs.push(job)
  }
  return jobs
}

function sanitizeJob(raw: unknown): ScheduledJob | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  if (obj.scope !== undefined && obj.scope !== 'session') return undefined
  if (typeof obj.id !== 'string' || !obj.id) return undefined
  if (typeof obj.name !== 'string' || !obj.name) return undefined
  if (typeof obj.prompt !== 'string') return undefined

  const spec = sanitizeSpec(obj.spec)
  if (!spec) return undefined

  const status = sanitizeStatus(obj.status)
  if (!status) return undefined

  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now()
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt
  const nextRunAt = obj.nextRunAt === null
    ? null
    : typeof obj.nextRunAt === 'number' && Number.isFinite(obj.nextRunAt)
    ? obj.nextRunAt
    : null

  return {
    id: obj.id,
    name: obj.name,
    spec,
    prompt: obj.prompt,
    taskFile: typeof obj.taskFile === 'string' && obj.taskFile.trim() ? obj.taskFile.trim() : undefined,
    status,
    expandCommands: obj.expandCommands !== false,
    createdAt,
    updatedAt,
    nextRunAt,
    lastRunAt: typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt) ? obj.lastRunAt : undefined,
    runCount: typeof obj.runCount === 'number' && Number.isInteger(obj.runCount) && obj.runCount >= 0 ? obj.runCount : 0,
    maxRuns: typeof obj.maxRuns === 'number' && Number.isInteger(obj.maxRuns) && obj.maxRuns > 0 ? obj.maxRuns : undefined,
    expiresAt: typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? obj.expiresAt : undefined,
    consecutiveErrors: typeof obj.consecutiveErrors === 'number' && Number.isInteger(obj.consecutiveErrors) && obj.consecutiveErrors >= 0
      ? obj.consecutiveErrors
      : 0,
    history: sanitizeHistory(obj.history),
  }
}

function sanitizeSpec(raw: unknown): ScheduleSpec | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const rawText = typeof obj.raw === 'string' ? obj.raw : ''

  if (obj.kind === 'interval' && typeof obj.intervalMs === 'number' && Number.isFinite(obj.intervalMs) && obj.intervalMs > 0) {
    return { kind: 'interval', intervalMs: obj.intervalMs, raw: rawText }
  }
  if (obj.kind === 'once' && typeof obj.runAt === 'number' && Number.isFinite(obj.runAt)) {
    return { kind: 'once', runAt: obj.runAt, raw: rawText }
  }
  if (obj.kind === 'cron' && typeof obj.expression === 'string' && obj.expression.trim()) {
    return {
      kind: 'cron',
      expression: obj.expression.trim(),
      timezone: typeof obj.timezone === 'string' && obj.timezone.trim() ? obj.timezone.trim() : undefined,
      raw: rawText,
    }
  }
  return undefined
}

function sanitizeStatus(value: unknown): JobStatus | undefined {
  return value === 'active' || value === 'paused' || value === 'completed' || value === 'expired'
    ? value
    : undefined
}

function sanitizeHistory(raw: unknown): RunRecord[] {
  if (!Array.isArray(raw)) return []
  const records: RunRecord[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (typeof obj.triggeredAt !== 'number' || !Number.isFinite(obj.triggeredAt)) continue
    const outcome = obj.outcome === 'completed' || obj.outcome === 'dispatched' || obj.outcome === 'aborted' || obj.outcome === 'error'
      ? obj.outcome
      : undefined
    if (!outcome) continue
    records.push({
      triggeredAt: obj.triggeredAt,
      settledAt: typeof obj.settledAt === 'number' && Number.isFinite(obj.settledAt) ? obj.settledAt : undefined,
      outcome,
      note: typeof obj.note === 'string' ? obj.note : undefined,
    })
  }
  return records.slice(-MAX_HISTORY_PER_JOB)
}

type SessionReader = Pick<ExtensionContext['sessionManager'], 'getSessionId' | 'getSessionFile' | 'getHeader' | 'getEntries'>
