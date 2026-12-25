import { join } from 'node:path'
import { getAgentDir, readExtensionConfig } from '../../lib/settings'
import { isNum } from '../../lib/is'

const MIB = 1024 * 1024
/** 超出 Node 定时器的延时上限会被重置成 1 毫秒 */
export const MAX_TIMER_SECONDS = Math.floor(2_147_483_647 / 1000)

/** 日志目录由 Pi 用户环境决定，不接受项目路径覆盖 */
export function loadConfig() {
  const global = readExtensionConfig('bg', { projectTrusted: false })
  const config = readExtensionConfig('bg')

  return {
    enabled: config?.enabled !== false,
    showStatus: config?.showStatus !== false,
    directory: join(getAgentDir(), 'cache', 'bg'),
    maxLogBytes: integer(config?.maxLogBytes, MIB, 128 * MIB, 20 * MIB),
    // 检查会发起模型请求，不允许项目配置缩短间隔
    checkIntervalMs: integer(global?.checkIntervalSeconds, 1, MAX_TIMER_SECONDS, 300) * 1000,
    // 清理范围跨项目，不能让一个项目缩短其他项目的日志保留时间
    ttlDays: integer(global?.ttlDays, 1, 365, 7),
  }
}

function integer(value: unknown, min: number, max: number, fallback: number) {
  return isNum(value) && Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

export type BgConfig = ReturnType<typeof loadConfig>
