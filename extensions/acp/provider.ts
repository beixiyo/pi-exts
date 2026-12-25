import type { InitializeResponse, NewSessionResponse, PromptRequest, PromptResponse, RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk'
import { CreateElicitationRequest, methods, RequestError } from '@agentclientprotocol/sdk'
import type { AssistantMessage, SimpleStreamOptions, StreamFunction, TranscriptContext } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Binding } from './bindings'
import type { ResumeBinding } from './bindings'
import { describeSession, readCatalog, thinkingMap } from './catalog'
import type { AgentConfig } from './config'
import { commandHash } from './config'
import type { Transport } from './connection'
import { abortable, authenticate, describeError, launch } from './connection'
import { elicit, elicitationCancelled } from './elicitation'
import { applyPromptUsage, collectUserInput, createTurnOutput, permission, type UserInput, userPrompt } from './turn'
import { isRecord } from '../../lib/is'

const CANCEL_TIMEOUT_MS = 1500
const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
/** claude-acp、codex-acp 的插话扩展，由 `InitializeResponse._meta.steering.supported` 声明 */
const STEERING_METHOD = '_session/steering'
/** 不声明插话、但运行中再发 session/prompt 会立即结束旧请求并在新请求下继续的 agent（按 agentInfo.name 识别） */
const PROMPT_STEERING_AGENTS = new Set(['Antigravity ACP Server'])

/** 后端支持的插话方式；不支持时沿用 Pi 的排队，等回合结束后再发 */
function steeringMode(init: InitializeResponse | undefined): 'extension' | 'prompt' | undefined {
  const meta = init?._meta
  if (isRecord(meta) && isRecord(meta.steering) && meta.steering.supported === true) return 'extension'
  if (init?.agentInfo && PROMPT_STEERING_AGENTS.has(init.agentInfo.name)) return 'prompt'
}

/** 将 Pi 请求转成 ACP turn；一个活跃后端会话同一时间只允许一个 prompt */
export function createProvider(agents: AgentConfig[], host: Host) {
  let scope = new AbortController()
  let live: Live | undefined
  let busy = false
  const transports = new Set<Transport>()

  function open(agent: AgentConfig, cwd: string, ctx: ExtensionContext | undefined): Live {
    let current: Live
    const transport = launch(agent, cwd, {
      async requestPermission(request, requestSignal) {
        const turn = current.turn
        if (!turn || current.sessionId !== request.sessionId || turn.signal.aborted) return cancelled
        const signal = AbortSignal.any([turn.signal, requestSignal])
        return enqueueDialog(turn, () => permission(request, agent.autoApproveTools, ctx, signal))
      },
      async elicitation({ params: request, signal: requestSignal }) {
        if (!CreateElicitationRequest.isForm(request)) throw RequestError.invalidParams()
        const turn = current.turn
        if (!turn || !('sessionId' in request) || request.sessionId !== current.sessionId || turn.signal.aborted) return elicitationCancelled
        const signal = AbortSignal.any([turn.signal, requestSignal])
        return enqueueDialog(turn, () => elicit(request, agent.id, ctx, signal))
      },

      async sessionUpdate({ sessionId, update }) {
        if (sessionId !== current.sessionId || current.transport.signal.aborted) return
        if (update.sessionUpdate === 'config_option_update') current.state.configOptions = update.configOptions

        const turn = current.turn
        if (!turn || turn.signal.aborted) return // 包括 session/load 的历史回放
        turn.update(update)
        host.event({ agentId: agent.id, cwd, sessionId, update })
      },
    })
    transports.add(transport)
    transport.signal.addEventListener('abort', () => {
      void transport.close().then(() => transports.delete(transport))
    }, { once: true })
    current = { transport, state: {} }
    return current
  }

  async function reset() {
    scope.abort(new Error('Pi ACP session changed'))
    scope = new AbortController()
    live = undefined
    await Promise.all([...transports].map((transport) => transport.close()))
  }

  /**
   * 插话后没有被下一次调用接管的后端回合（例如 Pi 被中断、未投递插话）：取消并在终态后提交绑定，
   * 让下一个 prompt 仍能接回同一个后端会话
   */
  function abandonCarry(target = live) {
    const carry = target?.carry
    if (!target || !carry) return
    target.carry = undefined
    target.turn = undefined
    carry.end.abort()
    if (target.sessionId) target.transport.cancel(target.sessionId)
    // 期间已换用其他会话时不能再写回旧绑定
    void carry.response.then(() => {
      if (live === target && !target.turn && !target.carry) host.save(carry.ctx, carry.binding)
    }, () => {})
  }

  /**
   * 把处理中插入的用户消息立即转给后端；返回是否已送达
   *
   * 送达后当前 Pi 回复在后端确认处结束，Pi 投递这条排队消息时的下一次调用接管剩余输出。
   * 每段回复最多转发一条，保证和 Pi 逐条投递的消息一一对应
   */
  async function steer(input: UserInput): Promise<boolean> {
    const current = live
    const turn = current?.turn
    const mode = steeringMode(current?.init)
    if (!current?.sessionId || !turn || turn.steer || turn.signal.aborted || current.carry || !mode) return false
    const { transport, sessionId } = current
    const prompt = userPrompt(input, current.init?.agentCapabilities?.promptCapabilities?.image === true)

    if (mode === 'prompt') {
      const response = transport.request(() => transport.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt }), scope.signal, false)
      response.catch(() => {})
      turn.steer = { accepted: true, response }
      return true
    }

    turn.steer = { accepted: false }
    try {
      const result: unknown = await transport.request(() =>
        transport.connection.agent.request(STEERING_METHOD, { sessionId, prompt, _meta: { steering: { idleBehavior: 'promptRequired' } } }), turn.signal)
      if (isRecord(result) && result.outcome === 'injected' && current.turn === turn && !turn.signal.aborted) {
        turn.steer.accepted = true
        turn.handover?.()
        return true
      }
    }
    catch { /* 后端拒绝或回合已结束：交由 Pi 排队 */ }
    if (current.turn === turn) turn.steer = undefined
    return false
  }

  async function setup(agent: AgentConfig, cwd: string, ctx: ExtensionContext | undefined, previous: string | undefined, signal: AbortSignal): Promise<Live> {
    let current = open(agent, cwd, ctx)
    const init = async () => {
      current.init = await current.transport.initialize(signal, ctx?.hasUI === true)
      await authenticate(current.transport, agent, current.init, signal)
      return current.init.agentCapabilities
    }
    try {
      const caps = await init()
      const canLoad = caps?.loadSession || (caps?.sessionCapabilities && 'load' in caps.sessionCapabilities && !!caps.sessionCapabilities.load)
      const attempts = previous ? [...(caps?.sessionCapabilities?.resume ? ['resume'] : []), ...(canLoad ? ['load'] : [])] : []

      for (const method of attempts) {
        try {
          const params = { cwd, sessionId: previous!, mcpServers: [] }
          const { transport } = current
          current.state = await transport.request(() =>
            method === 'resume'
              ? transport.connection.agent.request(methods.agent.session.resume, params)
              : transport.connection.agent.request(methods.agent.session.load, params), signal)
          current.sessionId = previous
          current.defaultModel = readCatalog(agent, cwd)?.defaultModel ?? describeSession(current.state).defaultModel
          return current
        }
        catch (error) {
          signal.throwIfAborted()
          host.warn(ctx, `ACP ${method} failed for ${agent.id}: ${describeError(error, agent, current.init)}.`)
          // 失败的恢复可能还在回放或已更改服务端状态；不要复用连接
          await current.transport.close()
          signal.throwIfAborted()
          current = open(agent, cwd, ctx)
          await init()
        }
      }
      if (previous) host.warn(ctx, `ACP could not reconnect to the previous ${agent.id} session; starting a new session.`)
      const { transport } = current
      const result = await transport.request(() => transport.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }), signal)
      current.sessionId = result.sessionId
      current.state = result
      current.defaultModel = describeSession(result).defaultModel
      return current
    }
    catch (error) {
      await current.transport.close()
      signal.throwIfAborted()
      throw new Error(describeError(error, agent, current.init))
    }
  }

  async function configure(current: Live, modelId: string | undefined, options: SimpleStreamOptions | undefined, signal: AbortSignal) {
    const { transport } = current
    const sessionId = current.sessionId!
    let state = describeSession(current.state)
    const target = modelId ?? current.defaultModel
    if (target && target !== (state.model ? state.defaultModel : current.legacyModel ?? state.defaultModel)) {
      if (state.model) {
        const result = await transport.request(
          () => transport.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: state.model!.id, value: target }),
          signal,
        )
        current.state.configOptions = result.configOptions
      }
      else {
        await transport.request(() => transport.connection.agent.request('session/set_model', { sessionId, modelId: target }), signal)
        current.legacyModel = target
      }
      state = describeSession(current.state)
    }
    const effort = thinkingMap(state.thought)?.[options?.reasoning ?? 'off']
    if (effort && state.thought && state.thought.currentValue !== effort) {
      const result = await transport.request(
        () => transport.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: state.thought!.id, value: effort }),
        signal,
      )
      current.state.configOptions = result.configOptions
    }
  }

  const stream: StreamFunction = (model, context, options) => {
    const stream = createAssistantMessageEventStream()
    const partial: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: 'pending',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }

    const output = createTurnOutput(stream, partial, (size) => {
      model.contextWindow = size
    })
    const scopeSignal = scope.signal
    const signal = AbortSignal.any(options?.signal ? [scopeSignal, options.signal] : [scopeSignal])
    const turnEnd = new AbortController()

    const ctx = host.context()
    const input = host.input(options, context)
    const [agentId, ...segments] = model.id.split('/')
    const config = agents.find((agent) => agent.id === agentId)
    const agent = config && { ...config, env: { ...options?.env, ...config.env } }
    const cwd = ctx?.cwd ?? process.cwd()

    let current: Live | undefined
    let stopCarry: (() => void) | undefined
    let ownsLock = false
    let sent = false
    let keptAfterCancel = false

    void (async () => {
      try {
        signal.throwIfAborted()
        if (!agent) throw new Error(`Unknown ACP agent ${agentId}`)
        if (!ctx || input === undefined) throw new Error('ACP requires an active Pi user turn; auxiliary requests are not supported')
        if (input === null) throw new Error('The current Pi turn has no user input to send to ACP')
        if (busy) throw new Error('An ACP prompt is already active in this Pi session')
        busy = ownsLock = true

        const route = { agentId: agent.id, cwd, commandHash: commandHash(agent) }
        const owner = ctx.sessionManager.getSessionId()
        const key = JSON.stringify([owner, route.agentId, route.cwd, route.commandHash])
        // 插话后 Pi 投递这条消息时，接管仍在进行的后端回合，不再重复派发
        let adopted: Carry | undefined
        if (live?.carry) {
          if (live.key === key && !live.transport.signal.aborted) {
            current = live
            adopted = live.carry
            live.carry = undefined
          }
          else abandonCarry(live)
        }

        let response: Promise<PromptResponse>
        if (current && adopted) {
          const { transport } = current
          stopCarry = () => adopted!.end.abort()
          signal.addEventListener('abort', stopCarry, { once: true })
          turnEnd.signal.addEventListener('abort', stopCarry, { once: true })
          current.turn = {
            signal: AbortSignal.any([signal, transport.signal, turnEnd.signal]),
            dialogs: current.turn?.dialogs ?? Promise.resolve(),
            update: output.update,
          }
          stream.push({ type: 'start', partial })
          for (const update of adopted.buffer) output.update(update)
          response = adopted.response
        }
        else {
          const binding = host.lookup(ctx, route)
          const previous = binding?.sessionId

          if (live?.key === key && !live.transport.signal.aborted && previous && live.sessionId === previous) current = live
          else {
            await live?.transport.close()
            signal.throwIfAborted()
            if (binding === null) host.warn(ctx, `ACP context for ${agent.id} was reset; starting a new backend session.`)
            current = await setup(agent, cwd, ctx, previous ?? undefined, signal)
            current.key = key
            live = current
          }

          const { transport, sessionId } = current
          await configure(current, segments.length ? segments.join('/') : undefined, options, signal)

          let promptInput = input
          if (binding?.unsent.length) {
            if (sessionId !== previous) {
              host.warn(ctx, 'Earlier unsent messages were not replayed because the original ACP session could not be resumed.')
            }
            else {
              if (!ctx.hasUI) {
                throw new Error('Earlier ACP messages were not sent. Resume this session in an interactive Pi session to choose whether to include them.')
              }
              const include = 'Include earlier messages'
              const skip = 'Send only the current message'
              const choice = await abortable(() =>
                ctx.ui.select(
                  `ACP: ${binding.unsent.length} earlier user message(s) were not sent. Include them in this turn?`,
                  [include, skip],
                  { signal },
                ), signal)
              if (choice === include) promptInput = collectUserInput([...binding.unsent, { role: 'user', content: input }])!
              else if (choice !== skip) throw new DOMException('ACP turn interrupted', 'AbortError')
            }
          }
          const request: PromptRequest = {
            sessionId: sessionId!,
            prompt: userPrompt(promptInput, current.init?.agentCapabilities?.promptCapabilities?.image === true),
          }
          const replacement = await abortable(async () => options?.onPayload?.(request, model), signal) as PromptRequest | undefined
          // 插桩可替换 prompt，但不能改写隔离边界
          const payload = { ...(replacement ?? request), sessionId: sessionId! }
          signal.throwIfAborted()

          host.save(ctx, { ...route, owner, sessionId: null })
          current.turn = {
            signal: AbortSignal.any([signal, transport.signal, turnEnd.signal]),
            dialogs: Promise.resolve(),
            update: output.update,
          }
          stream.push({ type: 'start', partial })
          response = transport.request(() => transport.connection.agent.request(methods.agent.session.prompt, payload), scopeSignal, false)
        }
        sent = true

        const { transport, sessionId } = current
        const turn = current.turn
        // `_session/steering` 确认注入时原请求仍在进行，需要提前结束当前这段回复
        const handover = new Promise<undefined>((resolve) => {
          turn.handover = () => resolve(undefined)
        })
        const outcome = await abortable(() => Promise.race([response, handover]), signal).catch(async (error) => {
          if (!signal.aborted || scopeSignal.aborted) throw error
          transport.cancel(sessionId!)
          return abortable(() => response, AbortSignal.any([scopeSignal, AbortSignal.timeout(CANCEL_TIMEOUT_MS)]))
        })

        if (turn.steer?.accepted && !signal.aborted && outcome?.stopReason !== 'cancelled') {
          // 后端仍在回答插话：剩余输出先缓存，等 Pi 投递这条排队消息后由下一次调用接管
          const carry: Carry = {
            response: turn.steer.response ?? response,
            buffer: [],
            end: new AbortController(),
            ctx,
            binding: { ...route, owner, sessionId: sessionId! },
          }
          current.carry = carry
          current.turn = {
            signal: AbortSignal.any([scopeSignal, transport.signal, carry.end.signal]),
            dialogs: turn.dialogs,
            update: (update) => carry.buffer.push(update),
          }
          output.flush()
          partial.stopReason = 'stop'
          busy = ownsLock = false
          stream.push({ type: 'done', reason: partial.stopReason, message: partial })
          return
        }
        const result = outcome ?? await response
        current.turn = undefined

        turnEnd.abort()
        scopeSignal.throwIfAborted()
        transport.signal.throwIfAborted()

        host.save(ctx, { ...route, owner, sessionId: sessionId! })
        // 收到终态响应即表示后端不再处理该轮，即使 Ctrl+C 与正常结束同时发生
        if (signal.aborted || result.stopReason === 'cancelled') {
          keptAfterCancel = true
          throw new DOMException('ACP turn interrupted', 'AbortError')
        }

        output.flush()
        applyPromptUsage(partial.usage, 'usage' in result ? result.usage : undefined)
        // ACP 后端已结束本轮。Pi 的 length 会触发压缩和重试，不能用于远端会话
        if (result.stopReason !== 'end_turn') host.warn(ctx, `ACP agent ended the turn: ${result.stopReason}.`)
        partial.stopReason = 'stop'
        busy = ownsLock = false
        stream.push({ type: 'done', reason: partial.stopReason, message: partial })
      }
      catch (error) {
        output.flush()
        partial.stopReason = signal.aborted || (error instanceof Error && error.name === 'AbortError') ? 'aborted' : 'error'
        partial.errorMessage = partial.stopReason === 'aborted' ? 'ACP request cancelled' : agent ? describeError(error, agent, current?.init) : String(error)
        // Pi 从错误文本推断是否自动重试。已提交的 prompt 不能自动重放
        if (sent && !keptAfterCancel) {
          partial.errorMessage = partial.stopReason === 'aborted'
            ? 'ACP cancellation was not confirmed. The next prompt starts with fresh backend context.'
            : 'ACP turn failed after dispatch. The next prompt starts with fresh backend context.'
          if (partial.stopReason === 'error') host.warn(ctx, 'ACP backend stopped before confirming the turn.')
        }
        if (current && !keptAfterCancel) {
          current.turn = undefined
          if (live === current) live = undefined
          await current.transport.close()
        }
        if (ownsLock) busy = ownsLock = false
        stream.push({ type: 'error', reason: partial.stopReason, error: partial })
      }
      finally {
        turnEnd.abort()
        if (stopCarry) signal.removeEventListener('abort', stopCarry)
        if (ownsLock) busy = false
        stream.end()
      }
    })()
    return stream
  }
  return { stream, reset, steer, settle: () => abandonCarry() }
}

interface Live {
  key?: string
  transport: Transport
  init?: InitializeResponse
  sessionId?: string
  defaultModel?: string
  legacyModel?: string
  state: Omit<NewSessionResponse, 'sessionId'>
  turn?: Turn
  /** 插话后尚未被下一次 Pi 调用接管的后端回合 */
  carry?: Carry
}

/** 一次 Pi 调用期间的后端回合状态 */
interface Turn {
  signal: AbortSignal
  dialogs: Promise<void>
  update: (update: SessionUpdate) => void
  /** 已转发的插话：prompt 方式带新请求的响应；扩展方式在确认注入前 accepted 为 false */
  steer?: { accepted: boolean; response?: Promise<PromptResponse> }
  /** 确认注入后结束当前这段回复 */
  handover?: () => void
}

interface Carry {
  response: Promise<PromptResponse>
  /** 等待接管期间到达的文本、思考与用量更新 */
  buffer: SessionUpdate[]
  end: AbortController
  ctx: ExtensionContext
  /** 后端回合结束后要提交的绑定 */
  binding: Binding
}

function enqueueDialog<T>(turn: NonNullable<Live['turn']>, run: () => Promise<T>): Promise<T> {
  const result = turn.dialogs.then(run)
  turn.dialogs = result.then(() => {}, () => {})
  return result
}

/** 注入 Pi 生命周期、绑定存储与观察事件 */
export interface Host {
  context(): ExtensionContext | undefined
  input(options: SimpleStreamOptions | undefined, context: TranscriptContext): UserInput | null | undefined
  lookup(ctx: ExtensionContext, route: Omit<Binding, 'owner' | 'sessionId'>): ResumeBinding | null | undefined
  save(ctx: ExtensionContext, binding: Binding): void
  warn(ctx: ExtensionContext | undefined, message: string): void
  event(data: { agentId: string; cwd: string; sessionId: string; update: SessionUpdate }): void
}
