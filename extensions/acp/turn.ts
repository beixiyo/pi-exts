import type { ContentBlock, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk'
import type { AssistantMessage, AssistantMessageEventStream, UserMessage } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { AgentConfig } from './config'
import { abortable } from './connection'

/** 在 Pi 把 custom 转为 user 前收集当前轮排队的真实用户消息 */
export function collectUserInput(messages: readonly { role: string; content?: unknown }[]): UserInput | null {
  const start = messages.findLastIndex((message) => message.role === 'assistant') + 1
  const users = messages.slice(start).filter((message): message is UserMessage => message.role === 'user')

  if (!users.length) return null
  if (users.length === 1) return users[0]!.content
  const blocks: Exclude<UserInput, string> = []

  for (const [index, { content }] of users.entries()) {
    // 后端可能直接拼接文本块，显式保留不同用户消息之间的边界
    if (index > 0) blocks.push({ type: 'text', text: '\n\n' })
    if (typeof content === 'string') blocks.push({ type: 'text', text: content })
    else blocks.push(...content)
  }

  return blocks
}

/** ACP 保存对话历史；只转换当前的真实用户内容 */
export function userPrompt(content: UserInput, image: boolean): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return content.map((block) =>
    block.type === 'text' ? block : image
      ? { type: 'image', data: block.data, mimeType: block.mimeType }
      : { type: 'text', text: `[Image (${block.mimeType}) omitted: the ACP agent does not support image input.]` }
  )
}

/** 保留 agent 的原始 option ID；取消不等于选择拒绝选项 */
export async function permission(
  request: RequestPermissionRequest,
  auto: AgentConfig['autoApproveTools'],
  ctx: ExtensionContext | undefined,
  signal: AbortSignal,
): Promise<RequestPermissionResponse> {
  let optionId: string | undefined
  if (!signal.aborted) {
    if (auto) {
      const kind = auto === true ? 'allow_once' : auto
      optionId = request.options.find((option) => option.kind === kind)?.optionId
      // 后端未提供持久授权时，退到范围更小的本次授权；绝不反向升级
      if (optionId === undefined && kind === 'allow_always') {
        optionId = request.options.find((option) => option.kind === 'allow_once')?.optionId
      }
    }
    if (optionId === undefined && ctx?.hasUI && ctx.mode === 'tui' && request.options.length) {
      const labels = request.options.map((option, i) => `${i + 1}. ${option.name}`)
      try {
        const selected = await abortable(
          () => ctx.ui.select(request.toolCall.title ?? 'ACP tool permission', labels, { signal, blockedKind: 'permission' }),
          signal,
        )
        optionId = request.options[labels.indexOf(selected ?? '')]?.optionId
      }
      catch { /* 宿主关闭、用户取消或中止 */ }
    }
  }
  return { outcome: optionId !== undefined && !signal.aborted ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } }
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 合并部分 ACP 后端在 PromptResponse 上附带的 token 用量明细 */
export function applyPromptUsage(usage: AssistantMessage['usage'], raw: unknown): void {
  if (!raw || typeof raw !== 'object') return
  const data = raw as Record<string, unknown>
  const input = nonNegativeNumber(data.inputTokens)
  const output = nonNegativeNumber(data.outputTokens)
  const cacheRead = nonNegativeNumber(data.cachedReadTokens)
  const cacheWrite = nonNegativeNumber(data.cachedWriteTokens)
  const total = nonNegativeNumber(data.totalTokens)

  if (input !== undefined) usage.input = input
  if (output !== undefined) usage.output = output
  if (cacheRead !== undefined) usage.cacheRead = cacheRead
  if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite
  if (total !== undefined && total > 0) usage.totalTokens = total
  else if (usage.totalTokens === 0) usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite
}

/** ACP 工具已经在后端执行；绝不生成会被 Pi 再执行一次的 toolCall */
export function createTurnOutput(
  stream: AssistantMessageEventStream,
  partial: AssistantMessage,
  onContextWindow?: (size: number) => void,
) {
  let open: 'text' | 'thinking' | undefined

  function flush() {
    const contentIndex = partial.content.length - 1
    const content = partial.content[contentIndex]
    if (open === 'text' && content?.type === 'text') stream.push({ type: 'text_end', contentIndex, content: content.text, partial })
    if (open === 'thinking' && content?.type === 'thinking') stream.push({ type: 'thinking_end', contentIndex, content: content.thinking, partial })
    open = undefined
  }

  function append(type: 'text' | 'thinking', delta: string) {
    if (!delta) return
    if (open !== type) {
      flush()
      open = type
      partial.content.push(type === 'text' ? { type, text: '' } : { type, thinking: '' })
      stream.push({ type: `${type}_start`, contentIndex: partial.content.length - 1, partial })
    }
    const contentIndex = partial.content.length - 1
    const content = partial.content[contentIndex]!
    if (content.type === 'text') content.text += delta
    if (content.type === 'thinking') content.thinking += delta
    stream.push({ type: `${type}_delta`, contentIndex, delta, partial })
  }

  function update(value: SessionUpdate) {
    switch (value.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (value.content.type === 'text') append(value.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking', value.content.text)
        break
      case 'usage_update': {
        const used = nonNegativeNumber(value.used)
        const size = nonNegativeNumber(value.size)
        if (used !== undefined) partial.usage.totalTokens = used
        if (size !== undefined && size > 0) onContextWindow?.(size)
        const amount = nonNegativeNumber(value.cost?.amount)
        if (amount !== undefined) partial.usage.cost.total = amount
        break
      }
    }
  }

  return { update, flush }
}

/** Pi 原始用户消息内容，不含系统或扩展注入 */
export type UserInput = UserMessage['content']
