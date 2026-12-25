import { agent, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

const dir = process.env.FAKE_ACP_DIR
const log = (method, params) => appendFileSync(join(dir, 'requests.jsonl'), `${JSON.stringify({ method, params })}\n`)
const text = value => ({ type: 'text', text: value })
const model = { id: 'engine', name: 'Model', category: 'model', type: 'select', currentValue: 'base', options: [{ value: 'base', name: 'Base' }, { value: 'other/model', name: 'Other' }] }
const thought = { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ group: 'levels', name: 'Levels', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }] }
const state = () => process.env.FAKE_NO_MODELS ? {} : process.env.FAKE_LEGACY ? { models: { currentModelId: model.currentValue, availableModels: model.options.map(option => ({ modelId: option.value, name: option.name })) } } : { configOptions: [model, thought] }
const sessionFile = sessionId => join(dir, sessionId)
let authenticated = false
let finishCancelled
/** steer-wait 运行中等待插话；收到后用插话文本继续 */
let pendingSteer
const promptSteering = () => Boolean(process.env.FAKE_AGENT_NAME)
const handlers = conn => ({
  initialize(params) {
    log('initialize', params)
    return { protocolVersion: 1, authMethods: [{ id: 'fake-login', name: 'Login' }], agentCapabilities: {
      loadSession: true, sessionCapabilities: { close: {}, ...(!process.env.FAKE_NO_RESUME && { resume: {} }) },
      promptCapabilities: { image: !process.env.FAKE_NO_IMAGE },
    }, ...(process.env.FAKE_AGENT_NAME && { agentInfo: { name: process.env.FAKE_AGENT_NAME, version: '0.0.0' } }),
    ...(process.env.FAKE_STEERING && { _meta: { steering: { supported: true } } }) }
  },
  unstable_closeSession(params) {
    log('close', params)
    return {}
  },
  authenticate(params) {
    log('authenticate', params)
    authenticated = params.methodId === 'fake-login'
    return {}
  },
  newSession(params) {
    log('new', params)
    if (process.env.FAKE_SETUP_ERROR) throw new RequestError(500, 'Internal error: SETUP-SECRET', { token: 'ERROR-DATA-SECRET' })
    if (process.env.FAKE_AUTH && !authenticated) throw RequestError.authRequired()
    const sessionId = randomUUID()
    writeFileSync(sessionFile(sessionId), '')
    return { sessionId, ...state() }
  },
  unstable_resumeSession(params) {
    log('resume', params)
    if (process.env.FAKE_RESUME_ERROR || !existsSync(sessionFile(params.sessionId))) throw RequestError.internalError()
    return state()
  },
  async loadSession(params) {
    log('load', params)
    if (process.env.FAKE_LOAD_ERROR || !existsSync(sessionFile(params.sessionId))) throw RequestError.internalError()
    await conn.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: text('historical replay') } })
    return state()
  },
  setSessionConfigOption(params) {
    log('set', params)
    for (const item of [model, thought]) if (item.id === params.configId) item.currentValue = params.value
    return state()
  },
  async prompt(params) {
    log('prompt', params)
    const { sessionId, prompt } = params
    const update = value => conn.notify(methods.client.session.update, { sessionId, update: value })
    const input = prompt.find(item => item.type === 'text')?.text ?? ''
    // 仿 Antigravity：运行中再发 prompt 会立即结束旧请求，并在新请求下继续回答
    if (pendingSteer && promptSteering()) {
      const resume = pendingSteer
      pendingSteer = undefined
      resume(input)
      await delay(30)
      await update({ sessionUpdate: 'agent_message_chunk', content: text(`part2:${input}`) })
      return { stopReason: 'end_turn' }
    }
    if (input === 'steer-wait') {
      await update({ sessionUpdate: 'agent_message_chunk', content: text('part1') })
      const steered = await new Promise(resolve => { pendingSteer = resolve })
      if (promptSteering()) return { stopReason: 'end_turn' }
      await delay(30)
      await update({ sessionUpdate: 'agent_message_chunk', content: text(`part2:${steered}`) })
      return { stopReason: 'end_turn' }
    }
    await update({ sessionUpdate: 'agent_thought_chunk', content: text('thinking') })
    if (input === 'crash') {
      const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] })
      await new Promise(resolve => helper.stdout.once('data', resolve))
      log('helper', { pid: helper.pid })
      process.exit(77)
    }
    if (input === 'respond-to-cancel' || input === 'finish-after-cancel') {
      await new Promise(resolve => { finishCancelled = resolve })
      return { stopReason: input === 'respond-to-cancel' ? 'cancelled' : 'end_turn' }
    }
    if (input === 'noisy') {
      const unsupported = await conn.request('_vendor/ask', { secret: 'REQUEST-SECRET' }).catch(error => error.code)
      const invalid = await conn.request(methods.client.session.requestPermission, { secret: 'INVALID-SECRET' }).catch(error => error.code)
      log('request-errors', { unsupported, invalid })
      await conn.notify('_fake/extra', { secret: 'NOTIFICATION-SECRET' })
      await conn.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'future_type', secret: 'UPDATE-SECRET' } })
    }
    if (input === 'invalid-known-update') {
      await conn.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: { secret: 'INVALID-UPDATE-SECRET' } } } })
    }
    if (input === 'rate-limit-after-dispatch') throw new RequestError(429, 'rate limit')
    if (input === 'hold') {
      await delay(180)
      await update({ sessionUpdate: 'agent_message_chunk', content: text('late frame') })
      await delay(2000)
    }
    if (input.startsWith('elicit')) {
      const scope = { sessionId: input === 'elicit-wrong' ? randomUUID() : sessionId, message: 'Choose a color' }
      const cancellation = new AbortController()
      const request = conn.request(methods.client.elicitation.create, input === 'elicit-url'
        ? { ...scope, mode: 'url', url: 'https://example.com', elicitationId: 'link' }
        : {
          ...scope, mode: 'form',
          requestedSchema: input === 'elicit-empty' || input === 'elicit-integer'
            ? { type: 'object', properties: { value: input === 'elicit-empty' ? { type: 'string', enum: [] } : { type: 'integer' } }, required: ['value'] }
            : input === 'elicit-other'
            // agy 1.6.4 实际发出的结构（q1_other），以及 omp/Tern 的 `__other` 写法
            ? { type: 'object', properties: {
              q1: { type: 'array', title: 'Which colors do you like?', items: { anyOf: [
                { const: '1', title: 'Red' }, { const: '2', title: 'Green' }, { const: '3', title: 'Blue' },
              ] } },
              q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Which colors do you like?' },
              q2: { type: 'string', title: 'Which size?', oneOf: [{ const: '1', title: 'S' }, { const: '2', title: 'M' }] },
              q2__other: { type: 'string', title: 'Other', description: 'Describe a custom size' },
            } }
            : { type: 'object', properties: { color: { type: 'string', oneOf: [
            { const: 'b', title: 'Blue' }, { const: 'g', title: 'Green' },
          ] }, ...(input === 'elicit-defaults' && {
            name: { type: 'string', default: 'Alice' },
            enabled: { type: 'boolean', default: false },
            count: { type: 'integer', minimum: 1, default: 0 },
            labels: { type: 'array', default: ['x'], items: { type: 'string', enum: ['x', 'y'] } },
          }) }, required: ['color'] },
        }, { cancellationSignal: cancellation.signal })
      const timer = input === 'elicit-peer-cancel' ? setTimeout(() => cancellation.abort(), 250) : undefined
      const result = await request.catch(error => ({ code: error.code }))
      clearTimeout(timer)
      log('elicitation', result)
    }
    if (input === 'permission') {
      if (process.env.FAKE_TOOL_DELAY) await update({ sessionUpdate: 'agent_message_chunk', content: text('Before the tool') })
      const toolCall = { toolCallId: 'call', title: 'Fake tool', status: 'pending' }
      await update({ sessionUpdate: 'tool_call', ...toolCall })
      const result = await conn.request(methods.client.session.requestPermission, { sessionId, toolCall, options: [
        ...(!process.env.FAKE_NO_ALLOW_ALWAYS ? [{ name: 'Allow permanently', optionId: 'forever', kind: 'allow_always' }] : []),
        ...(!process.env.FAKE_NO_ALLOW_ONCE ? [{ name: 'Allow this time', optionId: 'once', kind: 'allow_once' }] : []),
        { name: 'Decline', optionId: 'reject', kind: 'reject_once' },
      ] })
      log('approval', result)
      if (process.env.FAKE_TOOL_DELAY) {
        await update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read sample', kind: 'read', status: 'in_progress' })
        await delay(Number(process.env.FAKE_TOOL_DELAY))
        await update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' })
      }
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', content: [{ type: 'content', content: text('Fake tool output preview') }] })
    }
    const previous = readFileSync(sessionFile(sessionId), 'utf8')
    writeFileSync(sessionFile(sessionId), input)
    await update({ sessionUpdate: 'agent_message_chunk', content: text(`reply:${input}:${previous}`) })
    if (input === 'usage') {
      await update({ sessionUpdate: 'usage_update', used: 17997, size: 1048576, cost: { amount: 0.12, currency: 'USD' } })
      return {
        stopReason: 'end_turn',
        usage: { inputTokens: 17971, outputTokens: 26, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 17997 },
      }
    }
    return { stopReason: 'end_turn' }
  },
  cancel(params) {
    log('cancel', params)
    finishCancelled?.()
    finishCancelled = undefined
  },
})
const app = agent()
const m = methods.agent
for (const [method, handler] of [
  [m.initialize, 'initialize'], [m.authenticate, 'authenticate'], [m.session.new, 'newSession'],
  [m.session.close, 'unstable_closeSession'], [m.session.resume, 'unstable_resumeSession'], [m.session.load, 'loadSession'],
  [m.session.setConfigOption, 'setSessionConfigOption'], [m.session.prompt, 'prompt'],
]) app.onRequest(method, ({ client, params }) => handlers(client)[handler](params))
app.onRequest('session/set_model', value => value, ({ params }) => {
  log('legacy-set', params)
  model.currentValue = params.modelId
  return {}
})
// 仿 claude-agent-acp / codex-acp 的插话扩展
app.onRequest('_session/steering', value => value, ({ params }) => {
  log('steering', params)
  if (!pendingSteer) return { outcome: 'promptRequired' }
  const resume = pendingSteer
  pendingSteer = undefined
  resume(params.prompt.find(item => item.type === 'text')?.text ?? '')
  return { outcome: 'injected' }
})
app.onNotification(m.session.cancel, ({ client, params }) => handlers(client).cancel(params))
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
