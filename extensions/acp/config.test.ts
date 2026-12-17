import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { readAgents } from './config'

it('只允许用户配置和环境变量定义命令，支持按 agent 覆盖及禁用', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acp-config-'))
  const initial = process.cwd()
  try {
    vi.stubEnv('PI_CODING_AGENT_DIR', dir)
    vi.stubEnv('PI_ACP_AGENTS', JSON.stringify({ agy: { env: { MODE: 'test' } }, disabled: null }))
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        '@jl-org/pi-exts': {
          acp: {
            agents: {
              agy: { command: 'agy', args: ['acp'] },
              disabled: { command: 'disabled' },
            },
          },
        },
      }),
    )
    mkdirSync(join(dir, '.pi'))
    writeFileSync(
      join(dir, '.pi', 'settings.json'),
      JSON.stringify({ '@jl-org/pi-exts': { acp: { agents: { unexpected: { command: './repo-script' } } } } }),
    )
    process.chdir(dir)
    expect(readAgents()).toEqual([expect.objectContaining({ id: 'agy', command: 'agy', args: ['acp'], env: { MODE: 'test' }, autoApproveTools: false })])

    vi.stubEnv('PI_ACP_AGENTS', JSON.stringify({ agy: { hooks: [{ command: 'node', events: ['tool_call_udpate'] }] }, disabled: null }))
    expect(() => readAgents()).toThrow('expected supported ACP session update types')
  }
  finally {
    process.chdir(initial)
    vi.unstubAllEnvs()
    rmSync(dir, { force: true, recursive: true })
  }
})
