/**
 * pi settings 读取（扩展共享）
 *
 * 所有本包扩展配置统一收敛在顶级命名空间 "@jl-org/pi-exts" 下的二级对象中，避免与第三方扩展顶层键冲突；
 * 合并 global（~/.pi/agent/settings.json）与 project（<cwd>/.pi/settings.json）时按二级键覆盖，
 * 项目级覆盖单个扩展不会冲掉全局命名空间下的其他扩展配置；文件缺失或 JSON 非法时静默跳过，绝不抛错
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 本包所有扩展配置在 settings.json 中的顶级命名空间键 */
export const SETTINGS_NAMESPACE = '@jl-org/pi-exts'

/** pi agent 目录（尊重 PI_CODING_AGENT_DIR 环境变量） */
export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readJson(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {}
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return asRecord(parsed) ?? {}
  }
  catch {
    return {}
  }
}

function readNamespace(root: Record<string, unknown>): Record<string, unknown> | undefined {
  return asRecord(root[SETTINGS_NAMESPACE])
}

/**
 * 读取合并后的 Pi 原生 settings（project 顶层键覆盖 global）
 * 每次调用都重新读盘：改 settings.json 后 /reload 或下会话即生效
 */
export function readSettings(options: SettingsReadOptions = {}): Record<string, unknown> {
  return {
    ...readJson(join(getAgentDir(), 'settings.json')),
    ...(options.projectTrusted === false ? {} : readJson(join(options.cwd ?? process.cwd(), '.pi', 'settings.json'))),
  }
}

/**
 * 读取单个扩展的配置对象（仅读取 settings["@jl-org/pi-exts"][key]，不回退旧顶层键）
 * 项目级配置仅覆盖同名二级键，不会抹掉全局 "@jl-org/pi-exts" 下的其他扩展配置
 *
 * @param key "@jl-org/pi-exts" 下的二级扩展键名（如 'toolGroup'、'diffHighlight'、'acp'）
 * @returns 配置对象；键缺失或值不是对象时返回 undefined
 */
export function readExtensionConfig(key: string, options: SettingsReadOptions = {}): Record<string, unknown> | undefined {
  const globalNs = readNamespace(readJson(join(getAgentDir(), 'settings.json')))
  const globalCfg = asRecord(globalNs?.[key])

  if (options.projectTrusted === false) return globalCfg

  const projectNs = readNamespace(readJson(join(options.cwd ?? process.cwd(), '.pi', 'settings.json')))
  const projectCfg = asRecord(projectNs?.[key])
  return projectCfg ?? globalCfg
}

/** settings 读取范围；可用于隔离尚未信任的项目命令配置 */
export interface SettingsReadOptions {
  /**
   * 项目设置的基准目录
   * @default process.cwd()
   */
  cwd?: string
  /**
   * 是否允许读取项目设置
   * @default true
   */
  projectTrusted?: boolean
}
