/**
 * agy --print /usage --output-format json 响应解析与命令定位测试
 */
import { describe, expect, it, vi } from 'vitest'
import { parseAgyUsage, resolveAgyCommand } from './agy'

const NOW = Date.parse('2026-11-28T03:00:00Z')

const SAMPLE = {
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.526675, reset_time: '2026-12-03T07:01:54Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.979832, reset_time: '2026-11-28T07:22:34Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.136285, reset_time: '2026-12-03T15:10:50Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
}

describe('parseAgyUsage', () => {
  it('Gemini 模型或默认模型按 Gemini 组展开 5h、wk 与周重置倒计时', () => {
    const segs = parseAgyUsage(SAMPLE, 'gemini-4-neon-high', NOW)
    expect(segs.map((s) => s.text)).toEqual(['5h 2% used', 'wk 47% used', 'wk reset 5d4h'])
    expect(segs[0]?.pct).toBeCloseTo(2.0168, 3)
    expect(segs[1]?.pct).toBeCloseTo(47.3325, 3)
    expect(segs[2]?.pct).toBeNull()
    expect(segs[2]?.resetsAt).toBe(Date.parse('2026-12-03T07:01:54Z'))

    // 无模型后缀（backend default）默认走 Gemini 组
    expect(parseAgyUsage(SAMPLE, undefined, NOW).map((s) => s.text)).toEqual(['5h 2% used', 'wk 47% used', 'wk reset 5d4h'])
  })

  it('Claude / GPT 模型匹配 3p 组，并忽略 epoch 0 的重置时间占位', () => {
    const claude = parseAgyUsage(SAMPLE, 'claude-opus-5-5-high', NOW)
    expect(claude.map((s) => s.text)).toEqual(['5h 0% used', 'wk 86% used', 'wk reset 5d12h'])
    expect(claude[0]?.resetsAt).toBeUndefined()

    const gpt = parseAgyUsage(SAMPLE, 'gpt-oss-120b-medium', NOW)
    expect(gpt.map((s) => s.text)).toEqual(['5h 0% used', 'wk 86% used', 'wk reset 5d12h'])
  })

  it('周重置缺失时回退显示 5h 重置倒计时', () => {
    const payload = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.8, reset_time: '2026-11-28T07:30:00Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '1970-01-01T00:00:00Z' },
            ],
          }],
        },
      },
    }
    expect(parseAgyUsage(payload, 'gemini-4-neon', NOW).map((s) => s.text)).toEqual(['5h 20% used', 'wk 10% used', '5h reset 4h30m'])
  })

  it('非 SUCCESS 状态抛错，空或畸形输入返回空数组', () => {
    expect(() => parseAgyUsage({ status: 'ERROR' }, 'gemini-4-neon', NOW)).toThrow(/status=ERROR/)
    expect(parseAgyUsage(null, 'gemini-4-neon', NOW)).toEqual([])
    expect(parseAgyUsage({ status: 'SUCCESS', command: { data: { groups: [] } } }, 'gemini-4-neon', NOW)).toEqual([])
  })
})

describe('resolveAgyCommand', () => {
  it('按用户级 ACP 配置匹配 agy 命令（支持绝对路径与 env），跳过非 agy agent', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
    vi.stubEnv(
      'PI_ACP_AGENTS',
      JSON.stringify({
        agy: { command: '/usr/local/bin/agy', env: { FOO: 'bar' } },
        claude: { command: 'claude-agent-acp' },
      }),
    )
    try {
      expect(resolveAgyCommand('agy/gemini-4-neon-high')).toEqual({
        command: '/usr/local/bin/agy',
        env: { FOO: 'bar' },
        remoteModelId: 'gemini-4-neon-high',
      })
      expect(resolveAgyCommand('agy')).toEqual({
        command: '/usr/local/bin/agy',
        env: { FOO: 'bar' },
      })
      expect(resolveAgyCommand('claude/opus')).toBeUndefined()
      expect(resolveAgyCommand(undefined)).toBeUndefined()
    }
    finally {
      vi.unstubAllEnvs()
    }
  })
})
