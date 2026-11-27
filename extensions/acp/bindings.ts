import type { UserMessage } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

/** Pi custom entries 随会话落盘，但不能把 /fork 复制来的绑定当成自己的 */
export const BINDING_ENTRY = 'pi-acp-binding-v1'

/** 只有当前路径上的最新记录也是该 agent 的全局最新记录时才可恢复 */
export function findBinding(session: ExtensionContext['sessionManager'], route: Omit<Binding, 'sessionId' | 'owner'>): ResumeBinding | null | undefined {
  const latest = session.getEntries().findLast((entry) =>
    entry.type === 'custom' && entry.customType === BINDING_ENTRY
    && (entry.data as Partial<Binding> | undefined)?.owner === session.getSessionId()
    && (entry.data as Partial<Binding> | undefined)?.agentId === route.agentId
  )
  if (latest?.type !== 'custom') return

  const branch = session.getBranch()
  const index = branch.findIndex((entry) => entry.id === latest.id)

  if (index < 0) return null
  const binding = latest.data as Binding
  if (binding.cwd !== route.cwd || binding.commandHash !== route.commandHash) return null
  if (!binding.sessionId) return null

  const messages = branch.slice(index + 1).flatMap((entry) => entry.type === 'message' ? [entry.message] : [])
  const first = messages.findIndex((message) => message.role === 'assistant')
  const unsent: UserMessage[] = []

  let users: UserMessage[] = []

  for (const [i, message] of messages.entries()) {
    if (message.role === 'user') users.push(message)
    if (message.role !== 'assistant') continue
    if (message.provider !== 'acp' || message.model.split('/')[0] !== route.agentId) return null
    if (i === first) {
      if (message.stopReason !== 'stop' && message.stopReason !== 'aborted') return null
    }
    else {
      // 每次派发前都会覆盖为 null，收到终态才写回。仍在旧绑定之后的空失败轮次没有派发
      if ((message.stopReason !== 'error' && message.stopReason !== 'aborted') || message.content.length) return null
      unsent.push(...users)
    }
    users = []
  }
  return { sessionId: binding.sessionId, unsent }
}

/** 已确认的后端会话，以及该绑定之后未派发的真实用户消息 */
export interface ResumeBinding {
  sessionId: string
  unsent: UserMessage[]
}

/** 在发 prompt 前记录空会话 ID；只有成功返回才提交，以隔离中断与迟到帧 */
export interface Binding {
  owner: string
  agentId: string
  cwd: string
  commandHash: string
  sessionId: string | null
}
