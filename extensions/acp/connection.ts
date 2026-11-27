import type {
  ClientRequestHandler,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk'
import { client as createClient, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentConfig } from './config'
import { isKnownUpdateType } from './update-types'

const CANCEL_GRACE_MS = 250
const KILL_GRACE_MS = 150

const exitCleanups = new Set<() => void>()
const killOnExit = () => {
  for (const cleanup of exitCleanups) cleanup()
}

/** 将中止与 SDK 请求解耦；关闭连接是调用方的责任 */
export async function abortable<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([run(), aborted])
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** 一个连接只属于一个工作目录与一个活跃会话 */
export function launch(agent: AgentConfig, cwd: string, handlers: ClientHandlers) {
  const grouped = process.platform !== 'win32'
  const child = spawn(agent.command, agent.args, { cwd, env: { ...process.env, ...agent.env }, detached: grouped, windowsHide: true })
  const lifetime = new AbortController()
  let cleanup: Promise<void> | undefined
  let cancelling = false
  let formsAdvertised = false
  // 消耗 stderr，避免堵塞；不将 CLI 可能输出的凭据写入 Pi 日志
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdout.on('error', () => {})

  const app = createClient()
    .onNotification(methods.client.session.update, ({ params }) => handlers.sessionUpdate(params))
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) => handlers.requestPermission(params, signal))
    .onRequest(methods.client.elicitation.create, (request) => {
      if (!formsAdvertised || !handlers.elicitation) throw RequestError.invalidParams()
      return handlers.elicitation(request)
    })
  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
  const connection = app.connect({
    ...stream,
    readable: stream.readable.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          if ('method' in message && !('id' in message) && message.method === methods.client.session.update) {
            const params = message.params
            if (params && typeof params === 'object' && 'update' in params) {
              const update = params.update
              if (
                update && typeof update === 'object' && 'sessionUpdate' in update
                && typeof update.sessionUpdate === 'string' && !isKnownUpdateType(update.sessionUpdate)
              ) return
            }
          }
          controller.enqueue(message)
        },
      }),
    ),
  })

  function kill(signal: NodeJS.Signals) {
    if (!child.pid) return
    try {
      if (grouped) process.kill(-child.pid, signal)
      else child.kill(signal)
    }
    catch { /* 进程组可能已经退出 */ }
  }

  const forceKill = () => kill('SIGKILL')
  if (!exitCleanups.size) process.once('exit', killOnExit)
  exitCleanups.add(forceKill)

  function close(reason = new Error('ACP connection closed')): Promise<void> {
    if (cleanup) return cleanup
    cleanup = Promise.resolve().then(async () => {
      if (cancelling) await delay(CANCEL_GRACE_MS)
      // 不等待 stdout EOF：后代可能继承管道，或忽略 SIGTERM
      connection.close(reason)
      kill('SIGTERM')
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      await delay(KILL_GRACE_MS)
      forceKill()
      exitCleanups.delete(forceKill)
      if (!exitCleanups.size) process.removeListener('exit', killOnExit)
    })
    lifetime.abort(reason)
    return cleanup
  }

  child.once('error', (error) => void close(new Error(`Cannot launch ACP agent ${agent.id}: ${error.message}`)))
  child.once('exit', (code, signal) => void close(new Error(`ACP agent ${agent.id} exited (${code ?? signal})`)))
  // stdout 可能先于 child 的 exit 事件关闭，给退出码一点时间抵达
  const onDisconnect = async () => {
    await delay(25)
    await close(new Error(`ACP agent ${agent.id} disconnected`))
  }
  void connection.closed.then(onDisconnect, onDisconnect)

  function request<T>(run: () => Promise<T>, signal: AbortSignal, timed = true) {
    return abortable(
      run,
      AbortSignal.any(
        timed
          ? [signal, lifetime.signal, AbortSignal.timeout(agent.timeoutMs)]
          : [signal, lifetime.signal],
      ),
    )
  }

  async function initialize(signal: AbortSignal, forms = false) {
    formsAdvertised = forms && handlers.elicitation !== undefined
    const result = await request(() =>
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        ...(formsAdvertised && { clientCapabilities: { elicitation: { form: {} } } }),
        clientInfo: { name: 'pi-acp', version: '1.0.0' },
      }), signal)
    if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error(`ACP agent ${agent.id} did not negotiate protocol v1`)
    return result
  }

  function cancel(sessionId: string) {
    if (lifetime.signal.aborted) return
    cancelling = true
    void connection.agent.notify(methods.agent.session.cancel, { sessionId }).finally(() => {
      cancelling = false
    }).catch(() => {})
  }

  return { connection, signal: lifetime.signal, request, initialize, cancel, close }
}

/** 不猜测认证方式，也不重放已发出的 prompt */
export async function authenticate(transport: Transport, agent: AgentConfig, init: InitializeResponse, signal: AbortSignal) {
  if (!agent.authMethod) return
  if (!init.authMethods?.some((method) => method.id === agent.authMethod)) {
    throw new Error(`ACP agent ${agent.id} did not advertise auth method ${agent.authMethod}`)
  }
  await transport.request(() => transport.connection.agent.request(methods.agent.authenticate, { methodId: agent.authMethod! }), signal)
}

/** 只返回可公开的 ACP 错误摘要，不包含 JSON-RPC error.data */
export function describeError(error: unknown, agent: AgentConfig, init?: InitializeResponse): string {
  if (error instanceof RequestError) {
    if (error.code === RequestError.authRequired().code) {
      const ids = init?.authMethods?.map((method) => method.id).filter((id) => /^[\w.-]{1,64}$/.test(id)).join(', ')
      return `ACP agent ${agent.id} requires authentication. Sign in with its CLI${ids ? ` or configure authMethod (${ids})` : ''}, then retry.`
    }
    // 远端原文可能含敏感信息；数字错误码也可能触发 Pi 的文本重试规则
    return 'The ACP backend rejected the protocol request.'
  }
  if (error instanceof Error && error.name === 'TimeoutError') return `ACP agent ${agent.id} exceeded the setup deadline`
  return error instanceof Error ? error.message : String(error)
}

interface ClientHandlers {
  sessionUpdate(params: SessionNotification): Promise<void>
  requestPermission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>
  elicitation?: ClientRequestHandler<CreateElicitationRequest, CreateElicitationResponse>
}

/** 活跃的 SDK stdio 连接 */
export type Transport = ReturnType<typeof launch>
