import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { collectStatus, shortenPath } from './collect'

it('shortenPath 缩写主目录前缀并忽略空值或根路径', () => {
  expect(shortenPath('/Users/demo', '/Users/demo')).toBe('~')
  expect(shortenPath('/Users/demo/projects/app', '/Users/demo/')).toBe('~/projects/app')
  expect(shortenPath('/Users/other/app', '/Users/demo')).toBe('/Users/other/app')
  expect(shortenPath('/Users/demo', '')).toBe('/Users/demo')
  expect(shortenPath('/', '/')).toBe('/')
})

it('collectStatus 在展示卡片缩写 cwd 并保持剪贴板原始路径与含空格路径引号安全', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-status-test-'))
  const fakeHome = join(root, 'home')
  const agentDir = join(fakeHome, '.pi', 'agent')
  const sessDir = join(agentDir, 'sessions')
  const sessFile = join(sessDir, 'demo.jsonl')
  const cwd = join(fakeHome, 'projects', 'demo-app')
  const spacedCwd = join(fakeHome, 'My Projects', 'demo app')

  vi.stubEnv('HOME', fakeHome)
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir)
  try {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(sessDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(sessFile, '')

    const pi = {
      exec: vi.fn().mockResolvedValue({ code: 0, stdout: 'main\n' }),
    } as unknown as ExtensionAPI
    const makeCtx = (targetCwd: string) =>
      ({
        cwd: targetCwd,
        thinkingLevel: 'high',
        model: { provider: 'openai-codex', id: 'gpt-5.6-sol' },
        getContextUsage: () => ({ percent: 18 }),
        sessionManager: {
          getSessionName: () => 'demo',
          getSessionFile: () => sessFile,
          getSessionDir: () => sessDir,
          getSessionId: () => 'sess-123',
        },
      }) as unknown as ExtensionCommandContext

    const normal = await collectStatus(pi, makeCtx(cwd))
    expect(normal.rows.find((row) => row.label === 'cwd')?.value).toBe('~/projects/demo-app')
    expect(normal.rows.find((row) => row.label === 'Resume')?.value).toBe('cd ~/projects/demo-app && pi --session sess-123')
    expect(normal.plainText).toContain(`cwd: ${cwd}`)

    const spaced = await collectStatus(pi, makeCtx(spacedCwd))
    expect(spaced.rows.find((row) => row.label === 'cwd')?.value).toBe('~/My Projects/demo app')
    expect(spaced.rows.find((row) => row.label === 'Resume')?.value).toBe(`cd "${spacedCwd}" && pi --session sess-123`)
  }
  finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})
