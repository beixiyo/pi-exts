import type { InitializeResponse, NewSessionResponse, SessionConfigOption } from '@agentclientprotocol/sdk'
import { methods } from '@agentclientprotocol/sdk'
import type { ModelThinkingLevel } from '@earendil-works/pi-ai'
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAgentDir } from '../../lib/settings'
import type { AgentConfig } from './config'
import { commandHash } from './config'
import { authenticate, describeError, launch } from './connection'

const levels = {
  off: ['off', 'none', 'disabled'],
  minimal: ['minimal', 'min'],
  low: ['low'],
  medium: ['medium'],
  high: ['high'],
  xhigh: ['xhigh', 'very_high'],
  max: ['max', 'maximum'],
} satisfies Partial<Record<ModelThinkingLevel, string[]>>

/** 不猜测不透明的选项值；只映射明确命名的 Pi 思考级别 */
export function thinkingMap(option?: SessionConfigOption) {
  if (!option || option.type !== 'select') return undefined
  return Object.fromEntries(
    Object.entries(levels).map(([level, aliases]) => [
      level,
      choices(option).find((value) => aliases.includes(value.value.toLowerCase()))?.value ?? null,
    ]),
  ) as Extract<ProviderModelConfig, { reasoning: boolean }>['thinkingLevelMap']
}

/** 兼容 ACP 的分组选项 */
export function choices(option: Extract<SessionConfigOption, { type: 'select' }>) {
  return option.options.flatMap((value) => 'options' in value ? value.options : [value])
}

/** 标准配置选项与仍在使用的 ACP v1 legacy models */
export function describeSession(session: Omit<NewSessionResponse, 'sessionId'>) {
  const selectors = session.configOptions?.filter((option) => option.type === 'select')
  const model = selectors?.find((option) => option.category === 'model' || option.id === 'model')
  const thought = selectors?.find((option) => option.category === 'thought_level' || option.id === 'thought_level')
  const legacy = legacyModelState(session)
  return {
    model,
    thought,
    defaultModel: model?.currentValue ?? legacy?.currentModelId,
    models: model
      ? choices(model).map((option) => ({ id: option.value, name: option.name }))
      : legacy?.availableModels.map((option) => ({ id: option.modelId, name: option.name })) ?? [],
  }
}

// 2.x 原样交付响应，但稳定 schema 不再声明旧 models 字段；只解析实际需要的值
function legacyModelState(session: object) {
  if (!('models' in session) || !session.models || typeof session.models !== 'object') return
  const state = session.models
  if (!('availableModels' in state) || !Array.isArray(state.availableModels)) return
  const availableModels = state.availableModels.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object' || !('modelId' in item) || typeof item.modelId !== 'string') return []
    return [{ modelId: item.modelId, name: 'name' in item && typeof item.name === 'string' ? item.name : item.modelId }]
  })
  const currentModelId = 'currentModelId' in state && typeof state.currentModelId === 'string' ? state.currentModelId : undefined
  return { availableModels, currentModelId }
}

/** 使用独立进程探测模型，绝不碰活跃对话 */
export async function discover(agent: AgentConfig, cwd: string, signal: AbortSignal): Promise<Catalog> {
  signal.throwIfAborted()
  const transport = launch(agent, cwd, {
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  let init: InitializeResponse | undefined
  try {
    init = await transport.initialize(signal)
    await authenticate(transport, agent, init, signal)
    const session = await transport.request(() => transport.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }), signal)
    const caps = init.agentCapabilities?.sessionCapabilities
    if (caps?.close) {
      await transport.request(() => transport.connection.agent.request(methods.agent.session.close, { sessionId: session.sessionId }), signal).catch(() => {})
      signal.throwIfAborted()
    }
    const { models, thought, defaultModel } = describeSession(session)
    return { models, defaultModel, thought, image: init.agentCapabilities?.promptCapabilities?.image === true }
  }
  catch (error) {
    signal.throwIfAborted()
    throw new Error(describeError(error, agent, init))
  }
  finally {
    await transport.close()
  }
}

function cachePath(agent: AgentConfig, cwd: string) {
  const dir = join(getAgentDir(), 'acp-catalog')
  const hash = commandHash({ ...agent, args: [...agent.args, cwd, agent.id] })
  return { dir, file: join(dir, `${hash}.json`) }
}

/** 缓存仅影响模型选择，不作为 live capability 或权限依据 */
export function readCatalog(agent: AgentConfig, cwd: string, maxAgeMs = Infinity): Catalog | undefined {
  try {
    const { file } = cachePath(agent, cwd)
    if (maxAgeMs !== Infinity && Date.now() - statSync(file).mtimeMs >= maxAgeMs) return undefined
    const result = JSON.parse(readFileSync(file, 'utf8')) as Catalog
    if (
      typeof result.image !== 'boolean' || !Array.isArray(result.models)
      || !result.models.every((model) => typeof model?.id === 'string' && typeof model.name === 'string')
    ) return undefined
    if (result.thought) thinkingMap(result.thought) // 忽略不兼容的旧缓存
    return result
  }
  catch {
    return undefined
  }
}

/** 原子替换，避免并行 Pi 实例读到半个目录快照 */
export function writeCatalog(agent: AgentConfig, cwd: string, catalog: Catalog) {
  const { dir, file } = cachePath(agent, cwd)
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify(catalog), { mode: 0o600 })
    renameSync(temp, file)
  }
  finally {
    rmSync(temp, { force: true })
  }
}

/** Pi 中 provider 为 acp，模型 ID 为 agentId 或 agentId/modelId */
export function modelEntries(agent: AgentConfig, catalog?: Catalog): ProviderModelConfig[] {
  const thinkingLevelMap = thinkingMap(catalog?.thought)
  const discovered = [...new Map(
    catalog?.models.filter(
      (model) => model.id.trim(),
    ).map((model) => [model.id, model]) ?? [],
  ).values()]
    .map((model) => ({ id: `${agent.id}/${model.id}`, name: `${agent.id} · ${model.name}` }))

  // 缓存缺失不代表后端没有模型列表；明确区分临时兜底与已探测的默认入口
  const entries = discovered.length ? discovered : [{
    id: agent.id,
    name: `${agent.id} · ${catalog ? 'Backend default' : 'Backend default (catalog unavailable)'}`,
  }]
  return entries.map((model) => ({
    ...model,
    reasoning: Object.entries(thinkingLevelMap ?? {}).some(([level, value]) => level !== 'off' && value !== null),
    thinkingLevelMap,
    input: catalog?.image === false ? ['text'] : ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  }))
}

/** 可跨 Pi 进程复用的发现结果 */
export interface Catalog {
  models: { id: string; name: string }[]
  defaultModel?: string
  thought?: SessionConfigOption
  image: boolean
}
