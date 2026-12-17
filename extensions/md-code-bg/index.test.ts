import {
  type ExtensionAPI,
  type ExtensionContext,
  getMarkdownTheme,
  initTheme,
  type MarkdownTransformer,
  type Theme,
  UserMessageComponent,
} from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import mdCodeBg, { transformInlineCode } from './index'

const CODE_FG = '\x1b[38;2;66;179;194m'
const CODE_BG = '\x1b[48;2;49;50;68m'
const USER_FG = '\x1b[38;2;220;224;240m'
const USER_BG = '\x1b[48;2;38;38;64m'
const THINKING_FG = '\x1b[38;2;127;132;142m'

const mockTheme = {
  getFgAnsi: (token: string) => token === 'userMessageText' ? USER_FG : token === 'thinkingText' ? THINKING_FG : '\x1b[39m',
  getBgAnsi: (token: string) => token === 'userMessageBg' ? USER_BG : '\x1b[49m',
} as unknown as Theme

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('md-code-bg', () => {
  it('user 表面行内代码结束后恢复 userMessageText 与 userMessageBg，不输出 \\x1b[49m 掏空背景', () => {
    const out = transformInlineCode(
      '- `vv-git.nvim` 全量测试：`sh tests/run.sh` — 146/146 通过',
      'user',
      { fg: CODE_FG, bg: CODE_BG },
      mockTheme,
    )

    expect(out).toContain(`${CODE_BG}${CODE_FG} vv-git.nvim ${USER_FG}${USER_BG}`)
    expect(out).toContain(`${CODE_BG}${CODE_FG} sh tests/run.sh ${USER_FG}${USER_BG}`)
    expect(out).not.toContain('\x1b[49m')
    expect(out).not.toContain('\x1b[39m')
  })

  it('assistant-thinking 恢复 thinkingText 前景，assistant 正常重置前景与背景，围栏代码块不受影响', () => {
    const thinking = transformInlineCode('先看 `index.ts` 文件', 'assistant-thinking', { fg: CODE_FG, bg: CODE_BG }, mockTheme)
    expect(thinking).toBe(`先看 ${CODE_BG}${CODE_FG} index.ts ${THINKING_FG}\x1b[49m 文件`)

    const assistant = transformInlineCode('运行 `pnpm test` 即可', 'assistant', { fg: CODE_FG, bg: CODE_BG }, mockTheme)
    expect(assistant).toBe(`运行 ${CODE_BG}${CODE_FG} pnpm test \x1b[39m\x1b[49m 即可`)

    const fenced = '```ts\nconst s = `raw`\n```\n~~~sh\necho `raw2`\n~~~\n正文 `ok`'
    const result = transformInlineCode(fenced, 'user', { fg: CODE_FG, bg: CODE_BG }, mockTheme)
    expect(result).toContain('const s = `raw`')
    expect(result).toContain('echo `raw2`')
    expect(result).toContain(`${CODE_BG}${CODE_FG} ok ${USER_FG}${USER_BG}`)
  })

  it('真实 UserMessageComponent 渲染含多行内代码与折行的用户消息时，整条消息及折行续行不断底色', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
    initTheme('dark')

    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>()
    const transformers: MarkdownTransformer[] = []
    const pi = {
      on(event: string, handler: (event: unknown, ctx: ExtensionContext) => void) {
        handlers.set(event, handler)
        return () => {}
      },
      registerMarkdownTransformer(transformer: MarkdownTransformer) {
        transformers.push(transformer)
      },
    } as unknown as ExtensionAPI

    mdCodeBg(pi)
    expect(transformers).toHaveLength(1)

    // 模拟 session_start 绑定当前 theme
    handlers.get('session_start')?.({ type: 'session_start' }, { ui: { theme: mockTheme } } as unknown as ExtensionContext)

    const text = '- `vv-git.nvim` 专项测试连续 3 轮：`sh tests/run.sh test_discard_intent_to_add` — 10/10 × 3 全通过'
    const comp = new UserMessageComponent(text, getMarkdownTheme(), 1, transformers)
    const lines = comp.render(60)

    // 应发生折行，且正文行的内容区间内不能出现行中 \x1b[49m（仅允许行尾外层 bg 收口）
    const bodyLines = lines.filter((line) => stripTerminalSequences(line).trim().length > 0)
    expect(bodyLines.length).toBeGreaterThanOrEqual(2)

    for (const line of bodyLines) {
      const withoutTrailingReset = line.replace(/\x1b\[49m$/, '')
      expect(withoutTrailingReset).not.toContain('\x1b[49m')
    }
    // 折行续行应保持 userMessageBg，而非无底色
    expect(bodyLines[1]).toContain(USER_BG)
  })
})
