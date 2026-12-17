/**
 * 工具调用与思考过程分组引擎：纯函数推导分组 + 实时流式状态追踪
 *
 * 规则：
 * - 连续工具调用（含 codemode）归入同一组；纯工具步骤的思考过程按真实顺序一并吸收进该组
 * - 遇到非空 assistant 正文、用户消息、用户 bash、可见 custom 消息、compaction/branch_summary、
 *   错误/中断/截断提示或 alwaysVisibleTools 时立即切开，新开独立区域
 * - 仅含 toolCall（无正文）的 assistant 步骤不会切开分组
 */
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai'
import type { CodemodeToolDetails, MessageStartEvent, SessionEntry } from '@earendil-works/pi-coding-agent'
import type { ToolGroupConfig } from './config'

type AgentMessage = MessageStartEvent['message']
export type CodemodeNestedCall = CodemodeToolDetails['calls'][number]

/** 从会话条目和实时状态推导完整分组索引（纯函数，便于单测） */
export function deriveToolGroups(input: DeriveGroupsInput): DerivedGroups {
  const { entries, config, streamingMessage, liveCalls, componentHints, isAgentRunning = false } = input
  const alwaysVisible = new Set(config.alwaysVisibleTools)
  const soloFold = new Set(config.soloFoldTools)

  // 1. 先收集所有已落盘的 toolResult
  const persistedResults = new Map<string, ToolResultMessage>()
  for (const entry of entries) {
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      persistedResults.set(entry.message.toolCallId, entry.message)
    }
  }

  const groups: ToolGroup[] = []
  const callToGroup = new Map<string, CallGroupRef>()
  const groupedCallIds = new Set<string>()
  const absorbedThinkingCallIds = new Set<string>()
  const seenCallIds = new Set<string>()

  let pendingMembers: ToolGroupMember[] = []
  let pendingItems: ToolGroupItem[] = []
  let pendingThinkingAnchorIds: string[] = []

  const flush = (): ToolGroup | undefined => {
    if (pendingMembers.length === 0) {
      pendingItems = []
      pendingThinkingAnchorIds = []
      return undefined
    }
    const qualifies = pendingMembers.length >= config.minGroupSize
      || (pendingMembers.length === 1 && soloFold.has(pendingMembers[0]!.toolName))
    let created: ToolGroup | undefined
    if (qualifies) {
      const members = pendingMembers
      const items = pendingItems
      const group = buildGroup(members, items)
      groups.push(group)
      created = group
      for (let index = 0; index < members.length; index++) {
        const member = members[index]!
        callToGroup.set(member.id, { group, member, index, isHead: index === 0 })
        groupedCallIds.add(member.id)
      }
      for (const anchorId of pendingThinkingAnchorIds) {
        absorbedThinkingCallIds.add(anchorId)
      }
    }
    pendingMembers = []
    pendingItems = []
    pendingThinkingAnchorIds = []
    return created
  }

  const processAssistantMessage = (message: AssistantMessage, isStreaming: boolean) => {
    const hasText = hasVisibleAssistantText(message)
    const toolCalls = extractToolCalls(message)
    const thinkingRuns = extractThinkingRuns(message)

    // Pi 总是先渲染 AssistantMessageComponent，再渲染该消息携带的 ToolExecutionComponent：
    // 正文文字或截断提示出现在本条工具之前，因此先切开前面的组
    if (hasText || message.stopReason === 'length') {
      flush()
    }
    else if (toolCalls.length === 0 && (message.stopReason === 'error' || message.stopReason === 'aborted')) {
      flush()
    }

    const abortedOrErrored = !isStreaming && (message.stopReason === 'aborted' || message.stopReason === 'error')
    const messageError = abortedOrErrored
      ? (message.errorMessage || (message.stopReason === 'aborted' ? 'Operation aborted' : 'Error'))
      : undefined

    // 纯工具步骤中的思考：当开启 absorbThinking 且首条待处理工具可入组时，按顺序挂入当前待成组列表
    const firstNewCall = toolCalls.find((call) => !seenCallIds.has(call.id))
    const canAbsorbThinking = !hasText
      && message.stopReason !== 'length'
      && config.absorbThinking
      && thinkingRuns.length > 0
      && firstNewCall !== undefined
      && !alwaysVisible.has(firstNewCall.name)

    if (canAbsorbThinking) {
      pendingThinkingAnchorIds.push(firstNewCall.id)
      for (const run of thinkingRuns) {
        const thinking: ToolGroupThinking = {
          id: `${firstNewCall.id}#t${run.runIndex}`,
          anchorCallId: firstNewCall.id,
          runIndex: run.runIndex,
          text: run.text,
          lineCount: run.lineCount,
        }
        pendingItems.push({ kind: 'thinking', thinking })
      }
    }

    for (const call of toolCalls) {
      if (seenCallIds.has(call.id)) continue
      seenCallIds.add(call.id)

      if (alwaysVisible.has(call.name)) {
        flush()
        continue
      }

      const persisted = persistedResults.get(call.id)
      const live = liveCalls?.get(call.id)
      const hint = componentHints?.get(call.id)
      const member = buildMember(call, persisted, live, hint, messageError, isStreaming, isAgentRunning)
      pendingMembers.push(member)
      pendingItems.push({ kind: 'tool', member })
    }
  }

  // 2. 按时间线遍历已落盘条目
  for (const entry of entries) {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      flush()
      continue
    }
    if (entry.type === 'custom_message') {
      if (entry.display !== false) flush()
      continue
    }
    if (entry.type !== 'message') continue

    const message = entry.message
    if (message.role === 'user' || message.role === 'bashExecution') {
      flush()
      continue
    }
    if (message.role === 'custom') {
      if ((message as { display?: boolean }).display !== false) flush()
      continue
    }
    if (message.role === 'toolResult') continue
    if (message.role === 'assistant') {
      processAssistantMessage(message, false)
    }
  }

  // 3. 追加尚未落盘的流式 assistant 消息
  if (streamingMessage && streamingMessage.role === 'assistant') {
    processAssistantMessage(streamingMessage, true)
  }

  // 4. 兜底：极端情况下 tool_execution_start 先于 message_update 到达
  if (liveCalls) {
    for (const live of liveCalls.values()) {
      if (seenCallIds.has(live.id)) continue
      seenCallIds.add(live.id)
      if (alwaysVisible.has(live.toolName)) {
        flush()
        continue
      }
      const hint = componentHints?.get(live.id)
      const member = buildMember(
        { id: live.id, name: live.toolName, arguments: live.args },
        persistedResults.get(live.id),
        live,
        hint,
        undefined,
        true,
        true,
      )
      pendingMembers.push(member)
      pendingItems.push({ kind: 'tool', member })
    }
  }

  const trailingGroup = flush()
  // 当前回合仍在运行且末尾尚未出现正文/新区域边界时，标记该尾部工具组为活跃组（避免连续工具间隙反复折起闪动）
  const activeGroupId = isAgentRunning && trailingGroup ? trailingGroup.id : undefined

  return { groups, callToGroup, groupedCallIds, absorbedThinkingCallIds, activeGroupId }
}

/** 判断 assistant 消息是否包含可见正文（仅空白不算） */
export function hasVisibleAssistantText(message: AssistantMessage): boolean {
  if (!Array.isArray(message.content)) return false
  return message.content.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
}

/** 提取 assistant 消息里的顶层 toolCall 块 */
export function extractToolCalls(message: AssistantMessage): ExtractedToolCall[] {
  if (!Array.isArray(message.content)) return []
  const out: ExtractedToolCall[] = []
  for (const block of message.content) {
    if (block.type !== 'toolCall') continue
    if (typeof block.id !== 'string' || typeof block.name !== 'string') continue
    out.push({ id: block.id, name: block.name, arguments: block.arguments })
  }
  return out
}

/**
 * 提取 assistant 消息中的所有非空思考段（合并连续相邻的 thinking 块，与 Pi 原生 AssistantMessageComponent 保持一致）
 * 同时标注该思考段后是否尚未出现任何非空正文或工具调用（用于判断思考是否仍在流式输出）
 */
export function extractThinkingRuns(message: AssistantMessage): ExtractedThinkingRun[] {
  if (!Array.isArray(message.content)) return []
  const runs: ExtractedThinkingRun[] = []
  let runIndex = 0

  for (let i = 0; i < message.content.length; i++) {
    const block = message.content[i]
    if (!block || block.type !== 'thinking') continue

    const parts: string[] = []
    let end = i
    for (; end < message.content.length; end++) {
      const candidate = message.content[end]
      if (!candidate || candidate.type !== 'thinking') break
      const trimmed = typeof candidate.thinking === 'string' ? candidate.thinking.trim() : ''
      if (trimmed) parts.push(trimmed)
    }
    i = end - 1

    if (parts.length === 0) continue

    const text = parts.join('\n\n')
    let hasFollowingVisibleContent = false
    for (let j = end; j < message.content.length; j++) {
      const next = message.content[j]
      if (!next) continue
      if (next.type === 'toolCall') {
        hasFollowingVisibleContent = true
        break
      }
      if (next.type === 'text' && typeof next.text === 'string' && next.text.trim().length > 0) {
        hasFollowingVisibleContent = true
        break
      }
      if (next.type === 'thinking' && typeof next.thinking === 'string' && next.thinking.trim().length > 0) {
        hasFollowingVisibleContent = true
        break
      }
    }

    runs.push({
      runIndex: runIndex++,
      text,
      lineCount: text.split(/\r?\n/).length,
      isTrailing: !hasFollowingVisibleContent,
    })
  }

  return runs
}

/** 构造单个成员快照，按实时性优先级合并 hint / live / persisted 数据 */
function buildMember(
  call: ExtractedToolCall,
  persisted: ToolResultMessage | undefined,
  live: LiveCallState | undefined,
  hint: ComponentSnapshotHint | undefined,
  messageError: string | undefined,
  fromStreamingMessage: boolean,
  isAgentRunning: boolean,
): ToolGroupMember {
  const args = hint?.args ?? live?.args ?? call.arguments
  const finalResult = persisted
    ? { content: persisted.content, details: persisted.details, isError: Boolean(persisted.isError), durationMs: readDurationMs(persisted) }
    : live?.settled
    ? { content: live.result?.content ?? [], details: live.result?.details, isError: Boolean(live.isError), durationMs: live.durationMs }
    : hint?.result && !hint.isPartial
    ? { content: hint.result.content ?? [], details: hint.result.details, isError: Boolean(hint.result.isError), durationMs: hint.result.durationMs }
    : undefined

  const partialResult = !finalResult
    ? (live?.partialResult ?? (hint?.isPartial ? hint.result : undefined))
    : undefined

  let status: MemberStatus
  if (finalResult) {
    status = finalResult.isError ? 'error' : 'ok'
  }
  else if (messageError) {
    status = 'error'
  }
  else if (live?.running || fromStreamingMessage || (isAgentRunning && hint?.isPartial)) {
    // 仅当前活跃运行中的调用视为 running；历史恢复中缺少 toolResult 的残缺调用不再卡在 running
    status = 'running'
  }
  else {
    status = 'ok'
  }

  const effectiveResult = finalResult ?? partialResult
  const details = effectiveResult?.details
  const codemodeCalls = call.name === 'codemode' ? extractCodemodeCalls(details) : undefined
  const errorText = status === 'error'
    ? extractFirstErrorLine(finalResult?.content, messageError)
    : undefined

  const durationMs = finalResult?.durationMs
    ?? live?.durationMs
    ?? (live?.startedAt !== undefined && live.endedAt !== undefined ? Math.max(0, live.endedAt - live.startedAt) : undefined)

  return {
    id: call.id,
    toolName: call.name,
    args,
    status,
    resultContent: effectiveResult?.content,
    details,
    codemodeCalls,
    errorText,
    durationMs,
    startedAt: live?.startedAt,
    endedAt: live?.endedAt,
  }
}

function buildGroup(members: ToolGroupMember[], items: ToolGroupItem[]): ToolGroup {
  let runningCount = 0
  let errorCount = 0
  let doneCount = 0
  let thinkingCount = 0

  for (const member of members) {
    if (member.status === 'running') runningCount++
    else if (member.status === 'error') errorCount++
    else doneCount++
  }

  for (const item of items) {
    if (item.kind === 'thinking') thinkingCount++
  }

  return {
    id: members[0]!.id,
    headId: members[0]!.id,
    members,
    items,
    totalCount: members.length,
    thinkingCount,
    runningCount,
    errorCount,
    doneCount,
    hasRunning: runningCount > 0,
    durationMs: computeGroupDurationMs(members),
  }
}

/** 合并区间求总耗时（并行工具不重复累加）；缺少起止时间时回退求和已知 durationMs */
export function computeGroupDurationMs(members: readonly ToolGroupMember[], now = Date.now()): number | undefined {
  const intervals: Array<[number, number]> = []
  for (const member of members) {
    if (member.startedAt === undefined) continue
    const end = member.endedAt ?? (member.status === 'running' ? now : member.startedAt + (member.durationMs ?? 0))
    intervals.push([member.startedAt, Math.max(member.startedAt, end)])
  }

  if (intervals.length > 0) {
    intervals.sort((a, b) => a[0] - b[0])
    let total = 0
    let [curStart, curEnd] = intervals[0]!
    for (let i = 1; i < intervals.length; i++) {
      const [start, end] = intervals[i]!
      if (start <= curEnd) {
        if (end > curEnd) curEnd = end
      }
      else {
        total += curEnd - curStart
        curStart = start
        curEnd = end
      }
    }
    total += curEnd - curStart
    return total
  }

  let sum = 0
  let hasDuration = false
  for (const member of members) {
    if (typeof member.durationMs === 'number' && Number.isFinite(member.durationMs) && member.durationMs >= 0) {
      sum += member.durationMs
      hasDuration = true
    }
  }
  return hasDuration ? sum : undefined
}

function readDurationMs(message: ToolResultMessage): number | undefined {
  const value = (message as ToolResultMessage & { durationMs?: unknown }).durationMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function extractCodemodeCalls(details: unknown): readonly CodemodeNestedCall[] | undefined {
  if (!details || typeof details !== 'object') return undefined
  const calls = (details as Partial<CodemodeToolDetails>).calls
  if (!Array.isArray(calls)) return undefined
  return calls.filter((item): item is CodemodeNestedCall =>
    Boolean(item && typeof item === 'object' && typeof item.name === 'string' && typeof item.status === 'string'),
  )
}

function extractFirstErrorLine(content: readonly ContentBlock[] | undefined, fallback?: string): string | undefined {
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      const line = (block.text as string)
        .split(/\r?\n/)
        .map((item: string) => item.trim())
        .find((item: string) => item.length > 0)
      if (line) return line
    }
  }
  return fallback?.trim() || undefined
}

export type MemberStatus = 'running' | 'ok' | 'error'

export interface ContentBlock {
  type: string
  text?: string
  data?: string
  mimeType?: string
}

export interface ExtractedToolCall {
  id: string
  name: string
  arguments: unknown
}

export interface ExtractedThinkingRun {
  runIndex: number
  text: string
  lineCount: number
  /** 该思考段后是否尚未出现正文、工具调用或下一段思考 */
  isTrailing: boolean
}

export interface ToolGroupThinking {
  id: string
  anchorCallId: string
  runIndex: number
  text: string
  lineCount: number
}

export interface LiveCallState {
  id: string
  toolName: string
  args: unknown
  running: boolean
  settled: boolean
  isError: boolean
  startedAt?: number
  endedAt?: number
  durationMs?: number
  partialResult?: { content?: readonly ContentBlock[]; details?: unknown }
  result?: { content?: readonly ContentBlock[]; details?: unknown }
}

export interface ComponentSnapshotHint {
  args?: unknown
  isPartial: boolean
  result?: {
    content?: readonly ContentBlock[]
    details?: unknown
    isError?: boolean
    durationMs?: number
  }
}

export interface ToolGroupMember {
  id: string
  toolName: string
  args: unknown
  status: MemberStatus
  resultContent?: readonly ContentBlock[]
  details?: unknown
  codemodeCalls?: readonly CodemodeNestedCall[]
  errorText?: string
  durationMs?: number
  startedAt?: number
  endedAt?: number
}

/** 组内按时间顺序排列的条目（交错的工具调用与思考段） */
export type ToolGroupItem =
  | { kind: 'tool'; member: ToolGroupMember }
  | { kind: 'thinking'; thinking: ToolGroupThinking }

export interface ToolGroup {
  id: string
  headId: string
  members: readonly ToolGroupMember[]
  items: readonly ToolGroupItem[]
  totalCount: number
  thinkingCount: number
  runningCount: number
  errorCount: number
  doneCount: number
  hasRunning: boolean
  durationMs?: number
}

export interface CallGroupRef {
  group: ToolGroup
  member: ToolGroupMember
  index: number
  isHead: boolean
}

export interface DerivedGroups {
  groups: readonly ToolGroup[]
  callToGroup: ReadonlyMap<string, CallGroupRef>
  groupedCallIds: ReadonlySet<string>
  absorbedThinkingCallIds: ReadonlySet<string>
  /** 当前回合运行中且位于时间线末尾（未被后续正文或边界切开）的活跃工具组 ID */
  activeGroupId?: string
}

export interface DeriveGroupsInput {
  entries: readonly SessionEntry[]
  config: ToolGroupConfig
  streamingMessage?: AgentMessage
  liveCalls?: ReadonlyMap<string, LiveCallState>
  componentHints?: ReadonlyMap<string, ComponentSnapshotHint>
  isAgentRunning?: boolean
}
