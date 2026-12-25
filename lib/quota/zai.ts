/**
 * GLM Coding Plan（zai）配额 adapter
 *
 * 端点：GET {origin}/api/monitor/usage/quota/limit（Authorization 直接传 key）
 * 产出三段：5h 窗口、周窗口、周重置倒计时
 * 响应 unit 3 为 5h 窗口、unit 6 为周窗口；百分比优先，缺省由计数换算
 */
import { asNumber, fmtDuration } from './parse'
import type { ProviderAdapter, ProviderCredential, QuotaSegmentBase } from './types'
import { asRecord, isArr, isNum, isStr } from '../is'

interface QuotaWindow extends QuotaSegmentBase {
  resetsAt?: number
}

const ORIGINS: Record<string, string> = {
  zai: 'https://api.z.ai',
  'zai-coding-cn': 'https://open.bigmodel.cn',
}

/** 单窗口解析：优先响应自带百分比，缺省由计数（currentValue/usage）换算 */
function quotaWindow(prefix: string, limit: Record<string, unknown>): QuotaWindow | undefined {
  let pct = asNumber(limit.percentage)
  if (pct === undefined) {
    const used = asNumber(limit.currentValue)
    const total = asNumber(limit.usage)
    if (used !== undefined && total !== undefined && total > 0) pct = (used / total) * 100
  }
  if (pct === undefined) return undefined
  const resetsAt = asNumber(limit.nextResetTime)
  return { text: `${prefix} ${Math.round(pct)}% used`, pct, ...{ ...(resetsAt !== undefined ? { resetsAt } : {}) } }
}

/**
 * 解析 /quota/limit 响应为配额段；success:false / code≠200 的服务端拒绝抛错
 * 带上服务端 code+msg，供 QUOTA_DEBUG 排查；垃圾形态容错返回空段
 */
export function parseQuotaSegments(payload: unknown): QuotaSegmentBase[] {
  const root = asRecord(payload)
  if (root && (root.success === false || (isNum(root.code) && root.code !== 200))) {
    throw new Error(`zai quota api: code=${String(root.code)} msg=${isStr(root.msg) ? root.msg : ''}`)
  }
  const data = asRecord(root?.data)
  const segments: QuotaSegmentBase[] = []
  let weeklyReset: number | undefined

  const limits = isArr(data?.limits) ? data.limits : []
  for (const raw of limits) {
    const limit = asRecord(raw)
    if (!limit) continue
    if (limit.type !== 'TOKENS_LIMIT' && limit.type !== 'CREDIT_LIMIT') continue
    if (limit.unit === 3) {
      const seg = quotaWindow('5h', limit)
      if (seg) segments.push(seg)
    }
    else if (limit.unit === 6) {
      const seg = quotaWindow('wk', limit)
      if (seg) {
        segments.push(seg)
        weeklyReset = seg.resetsAt
      }
    }
  }
  if (weeklyReset !== undefined) {
    segments.push({ text: `wk reset ${fmtDuration(weeklyReset - Date.now())}`, pct: null })
  }
  return segments
}

export const zaiAdapter: ProviderAdapter = {
  providers: ['zai'],
  authKeys: Object.keys(ORIGINS),
  async fetchQuota({ key, authKey }: ProviderCredential, signal) {
    const origin = ORIGINS[authKey] ?? ORIGINS.zai!
    const res = await fetch(`${origin}/api/monitor/usage/quota/limit`, {
      headers: { Authorization: key },
      signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return parseQuotaSegments(await res.json())
  },
}
