import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)

it.skipIf(process.platform === 'win32')('Pi -p 只转发本轮真实输入，不执行启动探测，不泄露通知，也不重试已提交请求', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-cli-'))
  const sessions = join(dir, 'sessions')
  mkdirSync(sessions)
  const args = [
    '-ne',
    '-e',
    resolve('extensions/acp/index.ts'),
    '-e',
    resolve('extensions/acp/fixtures/inject.mjs'),
    '--session-dir',
    sessions,
    '--model',
    'acp/fake',
    '-p',
  ]
  const hookOutput = join(dir, 'hook.jsonl')
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({
      '@jl-org/pi-exts': {
        acp: {
          agents: {
            fake: {
              hooks: [{
                events: ['agent_message_chunk'],
                command: process.execPath,
                args: ['-e', 'const fs = require(\'node:fs\'); fs.appendFileSync(process.argv[1], fs.readFileSync(0, \'utf8\'))', hookOutput],
              }],
            },
          },
        },
      },
    }),
  )
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: dir,
    PI_ACP_AGENTS: JSON.stringify({
      fake: {
        command: process.execPath,
        args: [resolve('extensions/acp/fixtures/fake-agent.mjs')],
        env: { FAKE_ACP_DIR: dir },
      },
    }),
  }
  const invokeWith = (env: NodeJS.ProcessEnv, ...extra: string[]) => {
    const task = run(resolve('node_modules/.bin/pi'), [...args, ...extra], { cwd: dir, env, timeout: 12000 })
    task.child.stdin?.end()
    return task.catch((error) => {
      throw new Error(`${error.message}\nstdout: ${error.stdout}\nstderr: ${error.stderr}`, { cause: error })
    })
  }
  const invoke = (...extra: string[]) => invokeWith(env, ...extra)
  const requests = () => readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  try {
    const first = await invoke('noisy')
    expect(first.stdout).toContain('reply:noisy:')
    expect(readFileSync(hookOutput, 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([{
      agentId: 'fake',
      cwd: expect.any(String),
      sessionId: requests()[2].params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:noisy:' } },
    }])
    expect(first.stderr).not.toMatch(
      /NOTIFICATION-SECRET|UPDATE-SECRET|REQUEST-SECRET|INVALID-SECRET|Error handling notification|Unexpected result from ACP auxiliary request/,
    )
    expect(requests().map((row) => row.method)).toEqual(['initialize', 'new', 'prompt', 'request-errors'])
    expect(requests()[2].params.prompt).toEqual([{ type: 'text', text: 'noisy' }])
    expect(requests()[3].params).toEqual({ unsupported: -32601, invalid: -32602 })
    const session = readdirSync(sessions).find((file) => file.endsWith('.jsonl'))
    expect(session).toBeDefined()
    const second = await invoke('--session', join(sessions, session!), 'rate-limit-after-dispatch').catch((error) => error)
    expect(`${second.message ?? ''}${second.stderr ?? ''}${second.stdout ?? ''}`).toContain('ACP turn failed after dispatch')
    const prompts = requests().filter((row) => row.method === 'prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params.sessionId).toBe(prompts[0].params.sessionId)

    const malformed = await invoke('invalid-known-update')
    expect(malformed.stdout).toContain('reply:invalid-known-update:')
    // 已知标签仍走 SDK 校验，而不是把畸形文本块交给 Provider
    expect(malformed.stderr).toContain('Invalid params')
    expect(`${malformed.stderr}${malformed.stdout}`).not.toContain('INVALID-UPDATE-SECRET')

    const before = requests().length
    const setupFailure = await invokeWith({ ...env, FAKE_SETUP_ERROR: '1' }, 'do not dispatch').catch((error) => error)
    const output = `${setupFailure.message ?? ''}${setupFailure.stderr ?? ''}${setupFailure.stdout ?? ''}`
    expect(output).toContain('The ACP backend rejected the protocol request.')
    expect(output).not.toMatch(/Internal error|SETUP-SECRET|ERROR-DATA-SECRET/)
    expect(requests().slice(before).map((row) => row.method)).toEqual(['initialize', 'new'])
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)
