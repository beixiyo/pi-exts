/**
 * Antigravity CLI（agy）订阅配额 adapter
 *
 * 数据源：公开 CLI 命令 `agy --print /usage --output-format json --print-timeout 5s`
 * 仅当当前 ACP 模型配置的 command 指向 agy 时调用，只读用户级 settings.json / PI_ACP_AGENTS
 * 按当前模型 ID 自动匹配对应配额组（Gemini 组 vs Claude/GPT 3p 组），
 * 产出与 zai/codex 一致的段：5h 窗口、周窗口、周重置倒计时（无周重置时回退 5h 重置）
 */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { readExtensionConfig } from '../settings'
import { asNumber, asObject, fmtDuration } from './parse'
import type { QuotaSegmentBase } from './types'

const execFileAsync = promisify(execFile)

/** 解析 agy --print /usage --output-format json 响应为配额段 */
export function parseAgyUsage(payload: unknown, remoteModelId?: string, nowMs: number = Date.now()): QuotaSegmentBase[] {
  const root = asObject(payload)
  if (!root) return []
  if (typeof root.status === 'string' && root.status !== 'SUCCESS') {
    throw new Error(`agy usage status=${root.status}`)
  }

  const data = asObject(asObject(root.command)?.data)
  const rawGroups = Array.isArray(data?.groups) ? data.groups.map(asObject).filter((g): g is Record<string, unknown> => g !== undefined) : []
  if (!rawGroups.length) return []

  const group = pickGroup(rawGroups, remoteModelId)
  const rawBuckets = Array.isArray(group.buckets) ? group.buckets.map(asObject).filter((b): b is Record<string, unknown> => b !== undefined) : []

  let fiveHour: QuotaWindow | undefined
  let weekly: QuotaWindow | undefined

  for (const bucket of rawBuckets) {
    const remaining = asNumber(bucket.remaining_fraction)
    if (remaining === undefined) continue
    const usedPct = Math.max(0, Math.min(100, (1 - remaining) * 100))
    const resetsAt = parseResetTime(bucket.reset_time)

    if (bucket.window === '5h') {
      fiveHour = { label: '5h', text: `5h ${Math.round(usedPct)}% used`, pct: usedPct, resetsAt }
    }
    else if (bucket.window === 'weekly') {
      weekly = { label: 'wk', text: `wk ${Math.round(usedPct)}% used`, pct: usedPct, resetsAt }
    }
  }

  const segments: QuotaSegmentBase[] = []
  if (fiveHour) segments.push(toSegment(fiveHour))
  if (weekly) segments.push(toSegment(weekly))

  // 优先展示周重置（订阅周期主限额），无有效周重置再回退 5h 重置
  const resetSource = weekly?.resetsAt !== undefined ? weekly : fiveHour?.resetsAt !== undefined ? fiveHour : undefined
  if (resetSource?.resetsAt !== undefined) {
    segments.push({
      text: `${resetSource.label} reset ${fmtDuration(resetSource.resetsAt - nowMs)}`,
      pct: null,
      resetsAt: resetSource.resetsAt,
    })
  }
  return segments
}

/** 按当前 ACP modelId 从用户级配置解析 agy 命令；非 agy agent 返回 undefined */
export function resolveAgyCommand(modelId?: string): AgyCommandTarget | undefined {
  if (!modelId) return undefined
  const [agentId, ...rest] = modelId.split('/')
  if (!agentId) return undefined

  const agents = readUserAcpAgents()
  const raw = asObject(agents.get(agentId))
  const command = typeof raw?.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined
  if (!command) return undefined

  const bin = basename(command).toLowerCase()
  if (bin !== 'agy' && bin !== 'agy.exe') return undefined

  const rawEnv = asObject(raw?.env)
  const env: Record<string, string> = {}
  if (rawEnv) {
    for (const [k, v] of Object.entries(rawEnv)) {
      if (typeof v === 'string') env[k] = v
    }
  }

  return {
    command,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(rest.length > 0 ? { remoteModelId: rest.join('/') } : {}),
  }
}

/** 通过 agy CLI 拉取当前 ACP 模型的订阅配额段；非 agy 模型直接返回空数组 */
export async function fetchAgyQuota(modelId: string | undefined, signal: AbortSignal): Promise<QuotaSegmentBase[]> {
  const target = resolveAgyCommand(modelId)
  if (!target) return []

  const { stdout } = await execFileAsync(
    target.command,
    ['--print', '/usage', '--output-format', 'json', '--print-timeout', '5s'],
    {
      signal,
      timeout: 6_000,
      maxBuffer: 512 * 1024,
      env: target.env ? { ...process.env, ...target.env } : process.env,
    },
  )
  return parseAgyUsage(JSON.parse(stdout), target.remoteModelId)
}

function readUserAcpAgents(): Map<string, unknown> {
  const config = readExtensionConfig('acp', { projectTrusted: false })
  const agents = new Map(Object.entries(asObject(config?.agents) ?? {}))
  const overrides = process.env.PI_ACP_AGENTS
  if (overrides) {
    try {
      const parsed = asObject(JSON.parse(overrides))
      if (parsed) {
        for (const [id, value] of Object.entries(parsed)) {
          if (value === null) agents.delete(id)
          else agents.set(id, { ...(asObject(agents.get(id)) ?? {}), ...(asObject(value) ?? {}) })
        }
      }
    }
    catch {
      // 忽略损坏的环境变量覆盖，退回 settings.json
    }
  }
  return agents
}

function pickGroup(groups: readonly Record<string, unknown>[], remoteModelId?: string): Record<string, unknown> {
  const normalized = remoteModelId?.toLowerCase() ?? ''
  const isThirdParty = /claude|gpt/.test(normalized)

  const match = groups.find((group) => {
    const name = typeof group.name === 'string' ? group.name.toLowerCase() : ''
    const buckets = Array.isArray(group.buckets) ? group.buckets.map(asObject) : []
    if (isThirdParty) {
      return buckets.some((b) => typeof b?.id === 'string' && b.id.startsWith('3p-')) || /claude|gpt/.test(name)
    }
    return buckets.some((b) => typeof b?.id === 'string' && b.id.startsWith('gemini-')) || name.includes('gemini')
  })

  return match ?? groups[0]!
}

function parseResetTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const ts = Date.parse(value)
  // 过滤 1970-01-01T00:00:00Z 等未进入计时的零值占位
  return Number.isFinite(ts) && ts > 86_400_000 ? ts : undefined
}

function toSegment(win: QuotaWindow): QuotaSegmentBase {
  return { text: win.text, pct: win.pct, ...(win.resetsAt !== undefined ? { resetsAt: win.resetsAt } : {}) }
}

interface QuotaWindow {
  label: '5h' | 'wk'
  text: string
  pct: number
  resetsAt?: number
}

export interface AgyCommandTarget {
  command: string
  env?: Record<string, string>
  remoteModelId?: string
}
