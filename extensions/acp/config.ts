import { createHash } from 'node:crypto'
import { readExtensionConfig } from '../../lib/settings'
import { isKnownUpdateType } from './update-types'
import { asRecord, isArr, isBool, isNum, isRecord, isStr } from '../../lib/is'

/** 只从用户级配置和进程环境读取可执行命令，避免仓库借模型刷新执行命令 */
export function readAgents(): AgentConfig[] {
  const config = readExtensionConfig('acp', { projectTrusted: false })
  const overrides = process.env.PI_ACP_AGENTS
  const agents = new Map(Object.entries(asRecord(config?.agents) ?? {}))

  if (overrides) {
    const parsed: unknown = JSON.parse(overrides)
    if (!isRecord(parsed)) throw new Error('PI_ACP_AGENTS must be a JSON object')

    for (const [id, value] of Object.entries(parsed)) {
      if (value === null) agents.delete(id)
      else agents.set(id, { ...(asRecord(agents.get(id)) ?? {}), ...(asRecord(value) ?? {}) })
    }
  }

  return [...agents].map(([id, value]) => {
    const { command, args = [], env = {}, autoApproveTools = false, authMethod, timeoutMs = 15000, hooks } = asRecord(value) ?? {}
    if (
      !/^[\w.-]+$/.test(id) || !isStr(command) || !command.trim()
      || !isArr(args) || !args.every((arg) => isStr(arg))
      || !isRecord(env) || !Object.values(env).every((v) => isStr(v))
      || (!isBool(autoApproveTools) && autoApproveTools !== 'allow_once' && autoApproveTools !== 'allow_always')
      || (authMethod !== undefined && !isStr(authMethod))
      || !isNum(timeoutMs) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000
    ) {
      throw new Error(`Invalid ACP configuration for agent ${id}`)
    }

    return { id, command, args, env: env as Record<string, string>, autoApproveTools, authMethod, timeoutMs, hooks: readHooks(id, hooks) }
  })
}

function readHooks(id: string, hooks: unknown): HookConfig[] | undefined {
  if (hooks === undefined) return
  if (!isArr(hooks)) throw new Error(`Invalid ACP hooks for agent ${id}`)
  return hooks.map((value) => {
    const { events, command, args = [] } = asRecord(value) ?? {}
    if (
      !isArr(events) || !events.length || !events.every(isKnownUpdateType)
      || !isStr(command) || !command.trim() || !isArr(args) || !args.every((arg) => isStr(arg))
    ) {
      throw new Error(`Invalid ACP hook for agent ${id}: expected supported ACP session update types in events, a command and optional args`)
    }
    return { events, command, args }
  })
}

/** 绑定中只保存命令指纹，不保存环境变量值 */
export function commandHash(agent: AgentConfig): string {
  return createHash('sha256').update(JSON.stringify([
    agent.command,
    agent.args,
    Object.entries(agent.env).sort(([a], [b]) => a.localeCompare(b)),
    agent.authMethod,
  ])).digest('hex')
}

/** 用户信任的本地 ACP CLI */
export interface AgentConfig {
  id: string
  command: string
  args: string[]
  env: Record<string, string>
  /** false 手动审批；true 等同 allow_once；allow_always 须显式设置
   * @default false
   */
  autoApproveTools: boolean | 'allow_once' | 'allow_always'
  authMethod?: string
  timeoutMs: number
  /** 按事件类型启用的用户级脚本 */
  hooks?: HookConfig[]
}

/** ACP 更新观察脚本，事件载荷通过 stdin 传入 */
export interface HookConfig {
  events: string[]
  command: string
  args: string[]
}
