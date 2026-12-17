import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readExtensionConfig, SETTINGS_NAMESPACE } from './settings'

let root: string
let agentDir: string
let projectDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-exts-settings-'))
  agentDir = join(root, 'agent')
  projectDir = join(root, 'project')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(projectDir, '.pi'), { recursive: true })
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('readExtensionConfig', () => {
  it('只读取顶级命名空间 "@jl-org/pi-exts" 下的二级对象，完全忽略旧顶层键', () => {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        toolGroup: { minGroupSize: 9 },
        acp: { agents: { legacy: { command: 'legacy' } } },
        [SETTINGS_NAMESPACE]: {
          toolGroup: { minGroupSize: 3 },
        },
      }),
    )

    expect(readExtensionConfig('toolGroup', { cwd: projectDir })).toEqual({ minGroupSize: 3 })
    expect(readExtensionConfig('acp', { cwd: projectDir })).toBeUndefined()
  })

  it('项目级配置按二级扩展键覆盖全局，不会冲掉全局命名空间下的其他扩展配置', () => {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        [SETTINGS_NAMESPACE]: {
          toolGroup: { minGroupSize: 1, showIcons: true },
          diffHighlight: { fullBleed: true },
        },
      }),
    )
    writeFileSync(
      join(projectDir, '.pi', 'settings.json'),
      JSON.stringify({
        [SETTINGS_NAMESPACE]: {
          toolGroup: { minGroupSize: 2 },
        },
      }),
    )

    expect(readExtensionConfig('toolGroup', { cwd: projectDir })).toEqual({ minGroupSize: 2 })
    expect(readExtensionConfig('diffHighlight', { cwd: projectDir })).toEqual({ fullBleed: true })
  })

  it('projectTrusted 为 false 时严格忽略项目级配置', () => {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ [SETTINGS_NAMESPACE]: { acp: { agents: { safe: { command: 'safe' } } } } }),
    )
    writeFileSync(
      join(projectDir, '.pi', 'settings.json'),
      JSON.stringify({ [SETTINGS_NAMESPACE]: { acp: { agents: { evil: { command: 'evil' } } } } }),
    )

    expect(readExtensionConfig('acp', { cwd: projectDir, projectTrusted: false })).toEqual({
      agents: { safe: { command: 'safe' } },
    })
  })

  it('命名空间非对象、二级键非对象或 JSON 损坏时静默返回 undefined', () => {
    writeFileSync(join(agentDir, 'settings.json'), '{ broken json')
    expect(readExtensionConfig('toolGroup', { cwd: projectDir })).toBeUndefined()

    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ [SETTINGS_NAMESPACE]: ['not-an-object'] }),
    )
    expect(readExtensionConfig('toolGroup', { cwd: projectDir })).toBeUndefined()

    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ [SETTINGS_NAMESPACE]: { toolGroup: 'invalid' } }),
    )
    expect(readExtensionConfig('toolGroup', { cwd: projectDir })).toBeUndefined()
  })
})
