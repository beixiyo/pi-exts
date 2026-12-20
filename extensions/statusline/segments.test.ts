/**
 * quota 段按当前模型 provider 过滤的行为契约测试
 *
 * 捕获的失败面：footer 只显示当前 provider 的配额段（README 公共契约）；
 * 过滤写错、model 未就绪/切换间隙显示旧厂商段任一回归都会暴露
 */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'

vi.mock('./config', () => ({
  HEX_RE: /^#[0-9a-fA-F]{6}$/,
  CONFIG: {
    left: [],
    right: [],
    separator: { left: ' · ', right: '  ', color: 'dim' },
    statusRow: { enabled: true, color: 'muted' },
    hiddenStatusKeys: [],
    contextStyle: 'pct-used',
    labels: { ctx: 'ctx', used: 'used', thinking: 'thinking', noModel: 'no-model' },
    badge: { enabled: false, bg: '#4aa5f0', fg: undefined, maxWidth: null },
  },
  debug: () => {},
}))

import type { ExtensionAPI, ReadonlyFooterDataProvider, Theme } from '@earendil-works/pi-coding-agent'
import type { QuotaSegment } from '../../lib/quota'
import { CONFIG } from './config'
import statusline from './index'
import { createRender } from './render'
import { contextText, createRightTexts, createStatusItems, createStatusTexts, formatTokens, localizeQuotaText, sanitizeStatusText, type StatusSpan } from './segments'

const QUOTA: QuotaSegment[] = [
  { provider: 'zai', text: '5h 12% used', pct: 12 },
  { provider: 'zai', text: 'wk 30% used', pct: 30 },
  { provider: 'openai-codex', text: 'wk 1% used', pct: 1 },
]

function makeCtx(provider: string | undefined): ExtensionContext {
  return {
    model: provider === undefined ? undefined : { provider, id: 'x', name: 'X' },
    getContextUsage: () => null,
  } as unknown as ExtensionContext
}

const texts = (ctx: ExtensionContext) => createRightTexts(ctx, () => QUOTA)('quota')

const USAGE = { tokens: 84_500, contextWindow: 200_000, percent: 42.25 }
const EN = { ctx: 'ctx', used: 'used', thinking: 'thinking', noModel: 'no-model' }

describe('contextText 风格与文案', () => {
  it('四种 contextStyle 的默认英文输出', () => {
    expect(contextText('pct', USAGE, EN)).toBe('ctx 42% used')
    expect(contextText('pct-used', USAGE, EN)).toBe('ctx 42% 85K')
    expect(contextText('pct-total', USAGE, EN)).toBe('ctx 42%/200K')
    expect(contextText('used-total', USAGE, EN)).toBe('ctx 85K/200K')
  })

  it('labels 本地化文案生效', () => {
    expect(contextText('pct', USAGE, { ...EN, ctx: '上下文', used: '已用' })).toBe('上下文 42% 已用')
    expect(contextText('pct-used', USAGE, { ...EN, ctx: '上下文' })).toBe('上下文 42% 85K')
  })

  it('tokens/percent 未知时退占位', () => {
    expect(contextText('pct-used', { tokens: null, contextWindow: 200_000, percent: null }, EN)).toBe('ctx ?')
  })
})

describe('formatTokens', () => {
  it('K/M 阶梯换算与舍入', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(84_500)).toBe('85K')
    expect(formatTokens(200_000)).toBe('200K')
    expect(formatTokens(1_000_000)).toBe('1M')
    expect(formatTokens(1_540_000)).toBe('1.5M')
    expect(formatTokens(25_000_000)).toBe('25M')
  })
})

describe('localizeQuotaText', () => {
  it('替换尾部 % used 后缀；非百分比形态与默认文案原样返回', () => {
    expect(localizeQuotaText('5h 12% used', '已用')).toBe('5h 12% 已用')
    expect(localizeQuotaText('OR $4.20', '已用')).toBe('OR $4.20')
    expect(localizeQuotaText('wk reset 4d22h', '已用')).toBe('wk reset 4d22h')
    expect(localizeQuotaText('5h 12% used', 'used')).toBe('5h 12% used')
  })
})

describe('quota 段 provider 过滤', () => {
  it('只保留当前 provider 的段', () => {
    const parts = texts(makeCtx('zai'))
    expect(parts.map((p) => p.text)).toEqual(['5h 12% used', 'wk 30% used'])
  })

  it('无配额 adapter 的 provider（如 google）不显示任何段', () => {
    expect(texts(makeCtx('google'))).toEqual([])
  })

  it('model 未就绪不显示任何段（不用全量兜底）', () => {
    expect(texts(makeCtx(undefined))).toEqual([])
  })

  it('切换间隙的旧厂商段被过滤（缓存尚未刷新时不闪旧数据）', () => {
    // 切到 openai-codex 后缓存里还全是 zai 段：全部滤掉，等新数据落地
    const stale = QUOTA.filter((seg) => seg.provider === 'zai')
    const parts = createRightTexts(makeCtx('openai-codex'), () => stale)('quota')
    expect(parts).toEqual([])
  })

  it('带 modelId 的 ACP 配额段只匹配当前模型，切换到同 provider 其他模型时过滤旧池配额', () => {
    const acpQuota: QuotaSegment[] = [
      { provider: 'acp', modelId: 'agy/gemini-4-neon-high', text: '5h 2% used', pct: 2 },
      { provider: 'acp', modelId: 'agy/gemini-4-neon-high', text: 'wk 47% used', pct: 47 },
      { provider: 'acp', modelId: 'agy/gemini-4-neon-high', text: 'wk reset 5d4h', pct: null },
    ]
    const makeModelCtx = (id: string): ExtensionContext =>
      ({ model: { provider: 'acp', id, name: id }, getContextUsage: () => undefined }) as unknown as ExtensionContext
    expect(createRightTexts(makeModelCtx('agy/gemini-4-neon-high'), () => acpQuota)('quota').map((p) => p.text)).toEqual([
      '5h 2% used',
      'wk 47% used',
      'wk reset 5d4h',
    ])
    expect(createRightTexts(makeModelCtx('agy/claude-opus-5-5-high'), () => acpQuota)('quota')).toEqual([])
    expect(createRightTexts(makeModelCtx('claude/opus'), () => acpQuota)('quota')).toEqual([])
  })
})

describe('ACP 实时上下文覆盖', () => {
  const fallback = { tokens: 120, contextWindow: 128_000, percent: 0.09 }
  const acpUsage = { agentId: 'agy', tokens: 17_997, contextWindow: 1_048_576, percent: (17_997 / 1_048_576) * 100 }
  const makeContextCtx = (provider: string, id: string): ExtensionContext =>
    ({
      model: { provider, id, name: id },
      getContextUsage: () => fallback,
    }) as unknown as ExtensionContext

  it('当前模型为匹配的 ACP agent 时优先使用 usage_update', () => {
    const parts = createRightTexts(makeContextCtx('acp', 'agy/gemini-4-neon-medium'), () => [], () => acpUsage)('context')
    expect(parts).toEqual([{ text: 'ctx 2% 18K', pct: acpUsage.percent }])
  })

  it('切换到其他 ACP agent 或非 ACP provider 时回退到 ctx.getContextUsage()', () => {
    const otherAgent = createRightTexts(makeContextCtx('acp', 'claude/opus'), () => [], () => acpUsage)('context')
    const nonAcp = createRightTexts(makeContextCtx('openai-codex', 'agy/foo'), () => [], () => acpUsage)('context')
    expect(otherAgent).toEqual([{ text: 'ctx 0% 120', pct: fallback.percent }])
    expect(nonAcp).toEqual([{ text: 'ctx 0% 120', pct: fallback.percent }])
  })
})

describe('扩展状态独立行', () => {
  const footerData = (statuses: Record<string, string>): ReadonlyFooterDataProvider =>
    ({ getExtensionStatuses: () => new Map(Object.entries(statuses)) }) as unknown as ReadonlyFooterDataProvider

  it('清洗剥离终端转义序列与控制字符（回归：bg-task 浅蓝块污染色板）', () => {
    // pi-background-tasks 源码 lightBlue() 的真实产物形态
    const raw = '\x1b[48;2;183;223;255m\x1b[38;2;11;70;110m bg 1 running · Shift↓ \x1b[0m'
    expect(sanitizeStatusText(raw)).toBe('bg 1 running · Shift↓')
    expect(sanitizeStatusText('a\tb\nc  d')).toBe('a b c d')
  })

  it('冒号形式 SGR 与光标/清屏 CSI 同样被剥离；纯序列状态清洗为空（不占行）', () => {
    expect(sanitizeStatusText('\x1b[48:2::183:223:255mBG\x1b[0m')).toBe('BG')
    expect(sanitizeStatusText('\x1b[1;1HOVERWRITE')).toBe('OVERWRITE')
    expect(sanitizeStatusText('a\x1b[2Jb')).toBe('ab')
    expect(sanitizeStatusText('\x1b]8;;https://x\x07link\x1b]8;;\x07')).toBe('link')
    expect(sanitizeStatusText('\x1b[2J')).toBe('')
  })

  it('hiddenStatusKeys 过滤键，清洗后无内容的条目丢弃', () => {
    ;(CONFIG as unknown as { hiddenStatusKeys: string[] }).hiddenStatusKeys = ['mcp']
    try {
      const texts = createStatusTexts(footerData({
        'background-tasks': '\x1b[48;2;183;223;255m bg 1 running \x1b[0m',
        mcp: 'mcp ok',
        empty: ' \x1b[0m ',
      }))()
      expect(texts).toEqual(['bg 1 running'])
    }
    finally {
      ;(CONFIG as unknown as { hiddenStatusKeys: string[] }).hiddenStatusKeys = []
    }
  })

  it('createStatusItems + createRender 支持按 key 原位应用主题语义色且仍剥离原始 ANSI', () => {
    const items = createStatusItems(
      footerData({
        other: '\x1b[31mraw red\x1b[0m',
        schedule: '⏱ 1 job · ping due (typing) · /schedule',
      }),
      (key) => key === 'schedule' ? { tone: 'warning' } : undefined,
    )

    const taggedTheme = {
      fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    } as unknown as Theme
    const render = createRender(taggedTheme, () => [], () => [], items)
    const lines = render(120)

    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('<muted>raw red</muted>')
    expect(lines[1]).toContain('<warning>⏱ 1 job · ping due (typing) · /schedule</warning>')
    expect(lines[1]).not.toContain('\x1b[31m')
  })

  it('支持多个局部着色片段，跳过重叠并避免过期片段误染整项', () => {
    const data = footerData({ bg: '/bg · 1 running · \x1b[31m2 failed\x1b[0m · 3 done · 1 stopped' })
    let spans: StatusSpan[] = [
      { target: '2 failed', tone: 'error' },
      { target: '1 running', tone: 'warning' },
      { target: 'running', tone: 'accent' },
      { target: '3 done', tone: 'success' },
    ]
    const items = createStatusItems(data, () => ({ spans }))
    const theme = { fg: (color: string, text: string) => color === 'muted' ? text : `<${color}>${text}</${color}>` } as Theme
    const render = createRender(theme, () => [], () => [], items)
    expect(render(120)[1]).toBe(' /bg · <warning>1 running</warning> · <error>2 failed</error> · <success>3 done</success> · 1 stopped')
    spans = [{ target: '9 failed', tone: 'error' }]
    expect(render(120)[1]).toBe(' /bg · 1 running · 2 failed · 3 done · 1 stopped')
  })

  it('statusline:status-tone 事件支持 spans 更新、去重、非法载荷忽略与清空', async () => {
    const hooks = new Map<string, (...args: unknown[]) => unknown>()
    const events = new Map<string, (payload: unknown) => void>()
    const requestRender = vi.fn()
    let renderFooter!: (width: number) => string[]
    const data = {
      ...footerData({ bg: '/bg · 1 running · 1 failed' }),
      onBranchChange: () => () => {},
    } as unknown as ReadonlyFooterDataProvider
    const theme = { fg: (color: string, text: string) => color === 'muted' ? text : `<${color}>${text}</${color}>` } as Theme
    const api = {
      on: hooks.set.bind(hooks),
      events: { on: events.set.bind(events) },
    } as unknown as ExtensionAPI
    statusline(api)
    await hooks.get('session_start')!({}, {
      mode: 'tui',
      ui: {
        setFooter(factory: (tui: unknown, theme: Theme, footerData: ReadonlyFooterDataProvider) => { render: (width: number) => string[] }) {
          renderFooter = factory({ requestRender }, theme, data).render
        },
      },
    })
    const emitTone = events.get('statusline:status-tone')!
    const valid = { key: 'bg', spans: [{ target: '1 running', tone: 'warning' }, { target: '1 failed', tone: 'error' }] }
    emitTone(valid)
    expect(renderFooter(100)[1]).toBe(' /bg · <warning>1 running</warning> · <error>1 failed</error>')
    expect(requestRender).toHaveBeenCalledTimes(1)

    emitTone({ key: 'bg', spans: [{ target: '1 running', tone: 'warning' }, { target: '1 failed', tone: 'error' }] })
    emitTone({ key: 'bg', spans: [{ target: '', tone: 'warning' }] })
    emitTone({ key: 'bg', spans: 'bad' })
    expect(requestRender).toHaveBeenCalledTimes(1)
    expect(renderFooter(100)[1]).toBe(' /bg · <warning>1 running</warning> · <error>1 failed</error>')

    emitTone({ key: 'bg', spans: [] })
    expect(requestRender).toHaveBeenCalledTimes(2)
    expect(renderFooter(100)[1]).toBe(' /bg · 1 running · 1 failed')
  })
})
