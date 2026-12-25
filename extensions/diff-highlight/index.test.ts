import {
  createEditToolDefinition,
  type ExtensionAPI,
  initTheme,
  Theme,
  type ThemeBg,
  type ThemeColor,
  type ToolRendererResolver,
  type ToolRenderers,
} from '@earendil-works/pi-coding-agent'
import { Container, stripTerminalSequences, Text, visibleWidth } from '@earendil-works/pi-tui'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import toolIcons from '../tool-icons'
import { DEFAULTS, loadConfig } from './config'
import diffHighlight from './index'
import {
  applyInlineBgRanges,
  computeWordDiffRanges,
  parseDiffLines,
  renderHighlightedDiffLines,
  resolveDiffPalette,
  resolveLanguage,
  sanitizeInputText,
  wrapCodeLine,
} from './render'
import { HighlightedDiff } from './split'
import { isFn, isStr } from '../../lib/is'

const DARK_THEME_PATH = resolve(
  process.cwd(),
  'node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json',
)
const LIGHT_THEME_PATH = resolve(
  process.cwd(),
  'node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/light.json',
)
const PRETTY_CAT_PATH = resolve(process.cwd(), 'themes/pretty-cat.json')

function loadRealTheme(jsonPath: string, mode: 'truecolor' | '256color' = 'truecolor'): Theme {
  const raw = JSON.parse(readFileSync(jsonPath, 'utf-8')) as {
    name?: string
    appearance?: 'dark' | 'light'
    vars?: Record<string, string | number>
    colors: Record<string, string | number>
  }
  const vars = raw.vars ?? {}
  const resolveVal = (v: string | number): string | number => {
    if (!isStr(v)) return v
    let cur = v
    while (cur in vars) cur = String(vars[cur])
    return cur
  }
  const fgColors: Record<string, string | number> = {}
  const bgColors: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(raw.colors)) {
    const resolved = resolveVal(v)
    if (k.endsWith('Bg')) bgColors[k] = resolved
    else fgColors[k] = resolved
  }
  return new Theme(
    fgColors as Record<ThemeColor, string | number>,
    bgColors as Record<ThemeBg, string | number>,
    mode,
    { name: raw.name, appearance: raw.appearance },
  )
}

function chainResolvers(
  resolvers: ToolRendererResolver[],
  toolName: string,
  base: () => ToolRenderers | undefined,
): ToolRenderers | undefined {
  const resolveAt = (index: number): ToolRenderers | undefined =>
    index < resolvers.length
      ? resolvers[index]!(toolName, () => resolveAt(index + 1))
      : base()
  return resolveAt(0)
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('config.ts 外部 JSON 配置加载与归一化', () => {
  it('缺省或非法项全部回退默认值且绝不抛错', () => {
    expect(loadConfig({})).toEqual(DEFAULTS)

    const messy = loadConfig({
      enabled: 'yes',
      layout: 'grid',
      splitMinWidth: 12,
      appearance: 'neon',
      cardBg: 'not-a-color',
      fallbackBg: 999,
      fullBleed: 'no',
      dark: { addLine: '#zzzzzz', delLine: '', addWord: null, delWord: '#621D21' },
      light: { lineMix: 2.5, wordMix: -0.3, addLine: 'invalid' },
      wordDiff: { enabled: 123, minSimilarity: Number.NaN, maxTokens: 99999, pairing: 'fuzzy' },
      tabWidth: 0,
      indentWrappedLines: 'true',
      syntax: { enabled: null, plainFg: 'notAToken', contextFg: 'muted', filenames: 'bad', extensions: 42 },
    })

    expect(messy.enabled).toBe(true)
    expect(messy.layout).toBe('auto')
    expect(messy.splitMinWidth).toBe(110)
    expect(messy.appearance).toBe('auto')
    expect(messy.cardBg).toEqual(DEFAULTS.cardBg)
    expect(messy.fallbackBg).toEqual(DEFAULTS.fallbackBg)
    expect(messy.fullBleed).toBe(true)
    expect(messy.dark.addLine).toEqual(DEFAULTS.dark.addLine)
    expect(messy.light.lineMix).toBe(DEFAULTS.light.lineMix)
    expect(messy.light.wordMix).toBe(DEFAULTS.light.wordMix)
    expect(messy.wordDiff.minSimilarity).toBe(DEFAULTS.wordDiff.minSimilarity)
    expect(messy.wordDiff.maxTokens).toBe(DEFAULTS.wordDiff.maxTokens)
    expect(messy.wordDiff.pairing).toBe('equal')
    expect(messy.tabWidth).toBe(DEFAULTS.tabWidth)
    expect(messy.syntax.plainFg).toBe('text')
    expect(messy.syntax.contextFg).toBe('muted')
  })

  it('支持完整覆盖深浅色、外层背景模式、词级与语法映射（含 false 禁用）', () => {
    const cfg = loadConfig({
      layout: 'unified',
      splitMinWidth: 140,
      appearance: 'dark',
      cardBg: '#121314',
      fallbackBg: 'card',
      fullBleed: false,
      dark: { addLine: '#102010', delLine: '#201010', addWord: '#204020', delWord: '#402020' },
      light: { addLine: '#ddeedd', lineMix: 0.2, wordMix: 0.4 },
      wordDiff: { enabled: false, minSimilarity: 0.5, maxTokens: 500, pairing: 'none' },
      tabWidth: 4,
      indentWrappedLines: false,
      syntax: {
        enabled: true,
        plainFg: 'toolOutput',
        contextFg: 'dim',
        filenames: { Dockerfile: false, '.myrc': 'bash' },
        extensions: { '.ts': false, '.custom': 'rust' },
      },
    })

    expect(cfg.layout).toBe('unified')
    expect(cfg.splitMinWidth).toBe(140)
    expect(cfg.appearance).toBe('dark')
    expect(cfg.cardBg.kind).toBe('color')
    expect(cfg.fallbackBg).toEqual(cfg.cardBg)
    expect(cfg.fullBleed).toBe(false)
    expect(cfg.wordDiff).toEqual({ enabled: false, minSimilarity: 0.5, maxTokens: 500, pairing: 'none' })
    expect(cfg.tabWidth).toBe(4)
    expect(cfg.indentWrappedLines).toBe(false)
    expect(cfg.syntax.filenames).toEqual({ dockerfile: false, '.myrc': 'bash' })
    expect(cfg.syntax.extensions).toEqual({ ts: false, custom: 'rust' })

    // 用户映射优先于内置映射，false 可显式禁用
    expect(resolveLanguage('Dockerfile', cfg.syntax)).toBeUndefined()
    expect(resolveLanguage('/home/es/.myrc', cfg.syntax)).toBe('bash')
    expect(resolveLanguage('src/app.ts', cfg.syntax)).toBeUndefined()
    expect(resolveLanguage('src/lib.custom', cfg.syntax)).toBe('rust')
    expect(resolveLanguage('frontend/electron/env/.env.development', DEFAULTS.syntax)).toBe('ini')
    expect(resolveLanguage('.env', DEFAULTS.syntax)).toBe('ini')
  })
})

describe('安全边界：资源上限、控制序列净化与 Unicode 字素保护', () => {
  it('超长单侧追加/删除与超大双侧行不抛 RangeError 且安全降级', () => {
    const huge = '!'.repeat(150_000)
    expect(() => computeWordDiffRanges('same', `same${huge}`)).not.toThrow()
    expect(() => computeWordDiffRanges(`same${huge}`, 'same')).not.toThrow()

    const added = computeWordDiffRanges('same', `same${huge}`, { ...DEFAULTS.wordDiff, minSimilarity: 0 })
    expect(added.oldRanges).toEqual([])
    expect(added.newRanges).toEqual([{ start: 4, end: 4 + huge.length }])

    // 双侧均超预算时降级为空（行级高亮）而不建大矩阵
    const bothHuge = computeWordDiffRanges(`a ${'x '.repeat(400)}`, `a ${'y '.repeat(400)}`)
    expect(bothHuge).toEqual({ oldRanges: [], newRanges: [] })
  })

  it('净化文件内容中的 ANSI reset 与控制字符，防止破坏背景或错乱词级偏移', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const palette = resolveDiffPalette(darkTheme)!

    expect(sanitizeInputText('abc\x1b[0mdef\x07ghi')).toBe('abcdef ghi')
    expect(parseDiffLines(' 10 a\n    ...\n-15 ...').map((l) => l.kind)).toEqual(['context', 'raw', 'removed'])

    const diff = '-1 const \x1b[0mval = def\n+1 const \x1b[0mval = XYZ'
    const lines = renderHighlightedDiffLines(diff, 'notes.unknown', darkTheme, 50, {
      palette,
      fullBleed: true,
    })
    // 输入中的 \x1b[0m 已被彻底净化，不会中断行背景
    expect(lines[0]).not.toContain('\x1b[0m')
    expect(lines[1]).not.toContain('\x1b[0m')
    expect(stripTerminalSequences(lines[0]!).trimEnd()).toBe('-1 const val = def')
    expect(stripTerminalSequences(lines[1]!).trimEnd()).toBe('+1 const val = XYZ')
    // 词级背景精确包裹 def / XYZ，没有被 \x1b[0m 偏移
    expect(lines[0]).toContain(`${palette.removedWordBg}def`)
    expect(lines[1]).toContain(`${palette.addedWordBg}XYZ`)
  })

  it('词级高亮不拆开 Emoji 代理对与 Unicode 组合字符', () => {
    const { oldRanges, newRanges } = computeWordDiffRanges('😀a', '😃a')
    expect(oldRanges).toEqual([{ start: 0, end: 2 }])
    expect(newRanges).toEqual([{ start: 0, end: 2 }])

    const styled = applyInlineBgRanges('😀a', oldRanges, '\x1b[48;2;98;29;33m', '\x1b[48;2;45;22;21m')
    expect(styled).toBe('\x1b[48;2;98;29;33m😀\x1b[48;2;45;22;21ma')

    // 组合字符 e + U+0301 作为完整字素不被切开
    const combOld = 'a \u0065\u0301 ok'
    const combNew = 'a e ok'
    const comb = computeWordDiffRanges(combOld, combNew)
    expect(comb.oldRanges.map((r) => combOld.slice(r.start, r.end))).toEqual(['e\u0301'])
    const combStyled = applyInlineBgRanges(combOld, comb.oldRanges, '\x1b[48;2;98;29;33m', '\x1b[48;2;45;22;21m')
    expect(combStyled).toBe('a \x1b[48;2;98;29;33me\u0301\x1b[48;2;45;22;21m ok')
  })

  it('Tab 与等宽空格互换可产生词级差异，且正确映射到展开后的显示列', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const palette = resolveDiffPalette(darkTheme)!

    const diff = '-1 \tconst x = 1\n+1    const x = 1'
    const lines = renderHighlightedDiffLines(diff, 'src/tab.ts', darkTheme, 40, {
      palette,
      fullBleed: true,
    })
    expect(stripTerminalSequences(lines[0]!).trimEnd()).toBe('-1    const x = 1')
    expect(stripTerminalSequences(lines[1]!).trimEnd()).toBe('+1    const x = 1')
    // Tab 与 3 空格虽显示宽度相同，但原文不同，仍会标出词级差异
    expect(lines[0]).toContain(palette.removedWordBg)
    expect(lines[1]).toContain(palette.addedWordBg)
  })
})

describe('折行宽度不变量与空白保留', () => {
  it('宽度 1..12 的极窄终端（含长行号、中文、Emoji、纯空格与 Tab）绝不突破 width', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const diff = [
      ' 1024    const 标题 = "你好😀世界"',
      '-1025 \t   ',
      '+1025 const veryLongIdentifier = abcdefghijk',
      '      ...',
    ].join('\n')

    for (let width = 1; width <= 12; width++) {
      const lines = renderHighlightedDiffLines(diff, 'src/narrow.ts', darkTheme, width, { fullBleed: true })
      for (const line of lines) {
        expect(visibleWidth(line), `width=${width}, line=${JSON.stringify(line)}`).toBeLessThanOrEqual(width)
      }
    }
  })

  it('折行保留前导缩进与行尾空格，不被散文折行器 trimEnd() 吞掉', () => {
    const wrapped = wrapCodeLine('    foo   ', 6, 6)
    expect(wrapped).toEqual(['    fo', 'o   '])
    expect(wrapped.join('')).toBe('    foo   ')
  })

  it('正常宽度折行续行与代码列对齐，关闭 indentWrappedLines 时续行顶格', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const diff = '+12 const veryLongVariableName = computeSomethingImportant(firstArgument, secondArgument)'

    const indented = renderHighlightedDiffLines(diff, 'src/long.ts', darkTheme, 36, { fullBleed: true })
    expect(indented.length).toBeGreaterThan(1)
    expect(indented.every((l) => visibleWidth(l) === 36)).toBe(true)
    expect(stripTerminalSequences(indented[0]!).startsWith('+12 ')).toBe(true)
    expect(stripTerminalSequences(indented[1]!).startsWith('    ')).toBe(true)

    const noIndentCfg = loadConfig({ indentWrappedLines: false })
    const unindented = renderHighlightedDiffLines(diff, 'src/long.ts', darkTheme, 36, {
      config: noIndentCfg,
      fullBleed: true,
    })
    expect(unindented.every((l) => visibleWidth(l) === 36)).toBe(true)
    expect(stripTerminalSequences(unindented[1]!).startsWith('    ')).toBe(false)
  })
})

describe('语法高亮、多主题切换与 256 色模式', () => {
  it('同一 hunk 保留多行注释语法状态，省略行 ... 断开 hunk 不污染后续块', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const diff = [
      ' 1 /* multi-line',
      '+2  * still comment const fake = 1',
      ' 3  */',
      '   ...',
      '+9 const real = 42',
    ].join('\n')

    const lines = renderHighlightedDiffLines(diff, 'src/comment.ts', darkTheme, 60, { fullBleed: true })
    // 第 2 行在多行注释内，使用 syntaxComment 而非 syntaxKeyword
    expect(lines[1]).toContain(darkTheme.getFgAnsi('syntaxComment'))
    expect(lines[1]).not.toContain(`${darkTheme.getFgAnsi('syntaxKeyword')}const`)
    // 省略行之后的新 hunk 恢复正常关键字高亮
    expect(lines[4]).toContain(`${darkTheme.getFgAnsi('syntaxKeyword')}const`)
  })

  it('Markdown diff 使用 Pi 主题语义 token 完整着色且严格保留原文字符', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const diff = [
      ' 1 # Title',
      '-2 - **old** `code` [docs](https://a.com)',
      '+2 - [x] **new** `code` [docs](https://b.com)',
      '+3 > quoted line',
      '+4 ```ts',
      '+5 const n = 1',
      '+6 ```',
    ].join('\n')

    const lines = renderHighlightedDiffLines(diff, 'README.md', darkTheme, 80, { fullBleed: true })
    expect(lines).toHaveLength(7)
    expect(lines[0]).toContain(darkTheme.getFgAnsi('mdHeading'))
    expect(lines[1]).toContain(darkTheme.getFgAnsi('mdListBullet'))
    expect(lines[1]).toContain(darkTheme.getFgAnsi('mdCode'))
    expect(lines[1]).toContain(darkTheme.getFgAnsi('mdLink'))
    expect(lines[1]).toContain(darkTheme.getFgAnsi('mdLinkUrl'))
    expect(lines[2]).toContain(darkTheme.getFgAnsi('accent'))
    expect(lines[3]).toContain(darkTheme.getFgAnsi('mdQuoteBorder'))
    expect(lines[4]).toContain(darkTheme.getFgAnsi('mdCodeBlockBorder'))
    expect(lines[5]).toContain(darkTheme.getFgAnsi('syntaxKeyword'))
    // 严格保留每一行原文文本不丢字符
    expect(stripTerminalSequences(lines[1]!).trimEnd()).toBe('-2 - **old** `code` [docs](https://a.com)')
    expect(stripTerminalSequences(lines[2]!).trimEnd()).toBe('+2 - [x] **new** `code` [docs](https://b.com)')
  })

  it('HTML/Vue diff hunk 落在 <script> 内部（无开口标签）时自动按 JS/TS 高亮，纯散文不误染', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const scriptHunk = [
      ' 535   const placeholder = document.getElementById(\'placeholder\')',
      '-538   let track = store.get(\'a\', \'b\')',
      '+538   const savedTrack = store.get(\'a\')',
      '+546   function safeDecode(s) {',
    ].join('\n')

    const lines = renderHighlightedDiffLines(scriptHunk, 'index.html', darkTheme, 80, { fullBleed: true })
    expect(lines[0]).toContain(darkTheme.getFgAnsi('syntaxKeyword'))
    expect(lines[0]).toContain(darkTheme.getFgAnsi('syntaxString'))
    expect(lines[2]).toContain(darkTheme.getFgAnsi('syntaxKeyword'))
    expect(lines[3]).toContain(darkTheme.getFgAnsi('syntaxFunction'))

    // 普通 HTML 正文片段（无标签也无 JS/CSS 特征）不误触发关键字高亮
    const proseHunk = '-10 Welcome to our documentation site\n+10 Welcome to our new documentation site'
    const proseLines = renderHighlightedDiffLines(proseHunk, 'index.html', darkTheme, 80, { fullBleed: true })
    expect(proseLines[0]).not.toContain(darkTheme.getFgAnsi('syntaxKeyword'))
  })

  it('同一稳定 theme Proxy 引用在 dark 与 light 间切换时，组件自动更新配色缓存', () => {
    initTheme('dark')
    const darkTheme = loadRealTheme(DARK_THEME_PATH)
    const lightTheme = loadRealTheme(LIGHT_THEME_PATH)
    let active: Theme = darkTheme
    const themeProxy = new Proxy({} as Theme, {
      get(_target, prop) {
        const value = Reflect.get(active, prop, active)
        return isFn(value) ? value.bind(active) : value
      },
    })

    const palette = resolveDiffPalette(themeProxy, DEFAULTS)!
    const comp = new HighlightedDiff('-1 const a = 1\n+1 const a = 2', 'src/a.ts', themeProxy, DEFAULTS, palette, true, '\x1b[49m')

    const darkLines = comp.render(50)
    expect(darkLines[0]!.startsWith(resolveDiffPalette(darkTheme, DEFAULTS)!.removedLineBg)).toBe(true)

    // 切换 Proxy 背后的主题，不更换对象引用也不手动 invalidate，相同宽度下应自动感知
    active = lightTheme
    const lightLines = comp.render(50)
    expect(lightLines[0]!.startsWith(resolveDiffPalette(lightTheme, DEFAULTS)!.removedLineBg)).toBe(true)
    expect(lightLines[0]).not.toBe(darkLines[0])
  })

  it('256color 模式下生成 48;5 ANSI 背景色且区分增删行与词级高亮', () => {
    const theme256 = loadRealTheme(DARK_THEME_PATH, '256color')
    const palette = resolveDiffPalette(theme256, DEFAULTS)!
    expect(palette.addedLineBg).toMatch(/^\x1b\[48;5;\d+m$/)
    expect(palette.removedLineBg).toMatch(/^\x1b\[48;5;\d+m$/)
    expect(palette.addedLineBg).not.toBe(palette.removedLineBg)
  })
})

describe('Pi 集成：tool-icons 双向兼容、错误态、fallback 与外部 JSON 端到端', () => {
  it.each([
    ['diff-highlight 在前', (r: ToolRendererResolver[]) => [r[0]!, r[1]!]],
    ['tool-icons 在前', (r: ToolRendererResolver[]) => [r[1]!, r[0]!]],
  ])('两种注册顺序下（%s）外层中性底、diff 单层全宽铺满、标题图标与语法高亮并存', (_label, order) => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
    initTheme('dark')
    const prettyCat = loadRealTheme(PRETTY_CAT_PATH)
    const palette = resolveDiffPalette(prettyCat, DEFAULTS)!
    const neutralBg = prettyCat.getBgAnsi('toolPendingBg')
    const greenBoxBg = prettyCat.getBgAnsi('toolSuccessBg')

    const diffReg = vi.fn()
    const iconReg = vi.fn()
    diffHighlight({ registerToolRenderer: diffReg } as unknown as ExtensionAPI)
    toolIcons({ registerToolRenderer: iconReg, registerMarkdownTransformer: vi.fn() } as unknown as ExtensionAPI)

    const resolvers = order([diffReg.mock.calls[0]![0], iconReg.mock.calls[0]![0]])
    const original = createEditToolDefinition(process.cwd()) as unknown as ToolRenderers
    const wrapped = chainResolvers(resolvers, 'edit', () => original)!
    expect(wrapped.renderShell).toBe('self')

    const context = {
      state: {},
      cwd: process.cwd(),
      outputPad: 1,
      expanded: false,
      argsComplete: false,
      isPartial: false,
      isError: false,
      args: { path: 'src/app.ts', edits: [{ oldText: 'const a = 1', newText: 'const a = 2' }] },
      invalidate: vi.fn(),
    } as unknown as Parameters<NonNullable<ToolRenderers['renderCall']>>[2]

    const call = wrapped.renderCall!(context.args, prettyCat, context)
    wrapped.renderResult!(
      {
        content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/app.ts.' }],
        details: { diff: ' 1 // ctx\n-2 const a = 1\n+2 const a = 2', firstChangedLine: 2 },
      },
      { expanded: false, isPartial: false },
      prettyCat,
      context,
    )

    const rendered = call.render(70)
    const plain = rendered.map((line) => stripTerminalSequences(line).trimEnd())

    expect(plain[1]).toContain('edit src/app.ts')
    expect(plain[1]).not.toBe(' edit src/app.ts')
    expect(rendered[1]!.startsWith(neutralBg)).toBe(true)
    expect(rendered.some((line) => line.includes(greenBoxBg))).toBe(false)

    const ctxRow = rendered.find((l) => stripTerminalSequences(l).includes(' 1 // ctx'))!
    expect(ctxRow.startsWith(neutralBg)).toBe(true)

    const removedRow = rendered.find((l) => stripTerminalSequences(l).includes('-2 const a = 1'))!
    const addedRow = rendered.find((l) => stripTerminalSequences(l).includes('+2 const a = 2'))!
    expect(removedRow.startsWith(`${palette.removedLineBg} `)).toBe(true)
    expect(addedRow.startsWith(`${palette.addedLineBg} `)).toBe(true)
    expect(removedRow).not.toContain(neutralBg)
    expect(addedRow).not.toContain(neutralBg)
    expect(removedRow.match(/\x1b\[49m/g)?.length).toBe(1)
    expect(addedRow.match(/\x1b\[49m/g)?.length).toBe(1)
    expect(visibleWidth(removedRow)).toBe(70)
    expect(visibleWidth(addedRow)).toBe(70)

    // 同一 edit 卡片在宽屏 120 列自动切换为双栏 diff，左右外边距对称使用中性底色且绝不漏色
    const wideRendered = call.render(120)
    expect(wideRendered.every((line) => visibleWidth(line) === 120)).toBe(true)
    const splitDiffRow = wideRendered.find((l) => stripTerminalSequences(l).includes('-2 const a = 1'))!
    const splitPlain = stripTerminalSequences(splitDiffRow)
    expect(splitPlain).toContain('│')
    expect(splitPlain).toContain('+2 const a = 2')
    expect(splitDiffRow.startsWith(`${neutralBg} `)).toBe(true)
    expect(splitDiffRow.endsWith(`${neutralBg} \x1b[49m`)).toBe(true)
    expect(splitDiffRow.startsWith(`${palette.removedLineBg} `)).toBe(false)

    // 缩回窄屏 70 列时自动切回全宽单栏 diff
    const backToNarrow = call.render(70)
    const backRemoved = backToNarrow.find((l) => stripTerminalSequences(l).includes('-2 const a = 1'))!
    expect(stripTerminalSequences(backRemoved)).not.toContain('+2 const a = 2')
    expect(backRemoved.startsWith(`${palette.removedLineBg} `)).toBe(true)
  })

  it('先有成功 preview 后执行失败时，卡片背景切回 toolErrorBg 而非绿底，且不残留错位 full-bleed', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
    initTheme('dark')
    const prettyCat = loadRealTheme(PRETTY_CAT_PATH)
    const errorBg = prettyCat.getBgAnsi('toolErrorBg')
    const successBg = prettyCat.getBgAnsi('toolSuccessBg')

    const registerToolRenderer = vi.fn()
    diffHighlight({ registerToolRenderer } as unknown as ExtensionAPI)
    const resolver = registerToolRenderer.mock.calls[0]![0] as ToolRendererResolver
    const wrapped = resolver('edit', () => createEditToolDefinition(process.cwd()) as unknown as ToolRenderers)!

    const state: Record<string, unknown> = {}
    const baseCtx = {
      state,
      cwd: process.cwd(),
      outputPad: 1,
      expanded: false,
      argsComplete: false,
      isPartial: false,
      isError: false,
      args: { path: 'src/app.ts', edits: [{ oldText: 'const a = 1', newText: 'const a = 2' }] },
      invalidate: vi.fn(),
    } as unknown as Parameters<NonNullable<ToolRenderers['renderCall']>>[2]

    // 第一步：模拟 preview 成功
    const call = wrapped.renderCall!(baseCtx.args, prettyCat, baseCtx) as unknown as {
      preview?: unknown
      render: (w: number) => readonly string[]
    }
    call.preview = { diff: '-1 const a = 1\n+1 const a = 2', firstChangedLine: 1 }
    wrapped.renderCall!(baseCtx.args, prettyCat, { ...baseCtx, lastComponent: call as never })

    // 第二步：实际执行失败（isError: true）
    const errRes = wrapped.renderResult!(
      { content: [{ type: 'text', text: 'Permission denied' }], details: undefined },
      { expanded: false, isPartial: false },
      prettyCat,
      { ...baseCtx, isError: true },
    )

    const callLines = call.render(70)
    expect(callLines[1]!.startsWith(errorBg)).toBe(true)
    expect(callLines.some((l) => l.includes(successBg))).toBe(false)
    // diff 行在错误框中末尾恢复 errorBg，保证右侧 padding 不漏底
    const addedRow = callLines.find((l) => stripTerminalSequences(l).includes('+1 const a = 2'))!
    expect(addedRow.startsWith(errorBg)).toBe(true)
    expect(addedRow.endsWith(`${errorBg} \x1b[49m`)).toBe(true)

    const errText = errRes.render(70).map((l) => stripTerminalSequences(l)).join('\n')
    expect(errText).toContain('Permission denied')
  })

  it('无 callComponent 的 fallback 独立 diff 容器默认透明，且不误覆盖非原生结构', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
    initTheme('dark')
    const prettyCat = loadRealTheme(PRETTY_CAT_PATH)
    const neutralBg = prettyCat.getBgAnsi('toolPendingBg')

    const registerToolRenderer = vi.fn()
    diffHighlight({ registerToolRenderer } as unknown as ExtensionAPI)
    const resolver = registerToolRenderer.mock.calls[0]![0] as ToolRendererResolver
    const wrapped = resolver('edit', () => createEditToolDefinition(process.cwd()) as unknown as ToolRenderers)!

    const ctx = {
      state: {},
      cwd: process.cwd(),
      outputPad: 1,
      expanded: false,
      argsComplete: false,
      isPartial: false,
      isError: false,
      args: { path: 'src/app.ts', edits: [{ oldText: 'const a = 1', newText: 'const a = 2' }] },
      invalidate: vi.fn(),
    } as unknown as Parameters<NonNullable<ToolRenderers['renderResult']>>[3]

    const fallback = wrapped.renderResult!(
      {
        content: [{ type: 'text', text: 'ok' }],
        details: { diff: ' 1 // ctx\n-2 const a = 1\n+2 const a = 2', firstChangedLine: 2 },
      },
      { expanded: false, isPartial: false },
      prettyCat,
      ctx,
    )
    const lines = fallback.render(70)
    const ctxRow = lines.find((l) => stripTerminalSequences(l).includes(' 1 // ctx'))!
    // fallbackBg 默认为 transparent，上下文行不带 toolPendingBg
    expect(ctxRow).not.toContain(neutralBg)
    const addedRow = lines.find((l) => stripTerminalSequences(l).includes('+2 const a = 2'))!
    expect(addedRow.startsWith(resolveDiffPalette(prettyCat, DEFAULTS)!.addedLineBg)).toBe(true)

    // 当上游扩展返回自定义 Container（非 [Spacer, Text]）时不误覆盖
    const customContainer = new Container()
    customContainer.addChild(new Text('custom header', 0, 0))
    customContainer.addChild(new Text('custom body', 0, 0))
    const wrappedCustom = resolver('edit', () => ({
      renderCall: () => new Text('call', 0, 0),
      renderResult: () => customContainer,
    }))!
    const untouched = wrappedCustom.renderResult!(
      { content: [{ type: 'text', text: 'ok' }], details: { diff: '+1 a' } },
      { expanded: false, isPartial: false },
      prettyCat,
      ctx,
    )
    expect(stripTerminalSequences(untouched.render(50).join('\n'))).toContain('custom body')
  })

  it('端到端验证 settings.json 配置真实控制扩展渲染（配色、cardBg、wordDiff、enabled）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-diff-hl-e2e-'))
    try {
      // 1) enabled: false 时不注册
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ '@jl-org/pi-exts': { diffHighlight: { enabled: false } } }))
      vi.stubEnv('PI_CODING_AGENT_DIR', dir)
      const disabledReg = vi.fn()
      diffHighlight({ registerToolRenderer: disabledReg } as unknown as ExtensionAPI)
      expect(disabledReg).not.toHaveBeenCalled()

      // 2) 自定义外部 JSON 配色、cardBg 和关闭 wordDiff，完整走扩展注册与真实 edit 渲染
      writeFileSync(
        join(dir, 'settings.json'),
        JSON.stringify({
          '@jl-org/pi-exts': {
            diffHighlight: {
              enabled: true,
              cardBg: '#101418',
              dark: {
                addLine: '#112211',
                delLine: '#221111',
                addWord: '#224422',
                delWord: '#442222',
              },
              wordDiff: { enabled: false },
              tabWidth: 2,
            },
          },
        }),
      )

      initTheme('dark')
      const darkTheme = loadRealTheme(DARK_THEME_PATH)
      const reg = vi.fn()
      diffHighlight({ registerToolRenderer: reg } as unknown as ExtensionAPI)
      const resolver = reg.mock.calls[0]![0] as ToolRendererResolver
      const wrapped = resolver('edit', () => createEditToolDefinition(process.cwd()) as unknown as ToolRenderers)!

      const ctx = {
        state: {},
        cwd: process.cwd(),
        outputPad: 1,
        expanded: false,
        argsComplete: false,
        isPartial: false,
        isError: false,
        args: { path: 'src/cfg.ts', edits: [{ oldText: '\tconst a = 1', newText: '\tconst a = 2' }] },
        invalidate: vi.fn(),
      } as unknown as Parameters<NonNullable<ToolRenderers['renderCall']>>[2]

      const call = wrapped.renderCall!(ctx.args, darkTheme, ctx)
      wrapped.renderResult!(
        {
          content: [{ type: 'text', text: 'ok' }],
          details: { diff: '-1 \tconst a = 1\n+1 \tconst a = 2', firstChangedLine: 1 },
        },
        { expanded: false, isPartial: false },
        darkTheme,
        ctx,
      )

      const lines = call.render(60)
      // 标题行使用外部配置的 #101418
      expect(lines[1]!.startsWith('\x1b[48;2;16;20;24m')).toBe(true)
      // 增删行使用外部配置的 #221111 / #112211，且 wordDiff 已关闭不出现 addWord/delWord
      const removedRow = lines.find((l) => stripTerminalSequences(l).includes('-1   const a = 1'))!
      const addedRow = lines.find((l) => stripTerminalSequences(l).includes('+1   const a = 2'))!
      expect(removedRow).toBeDefined() // tabWidth: 2 => "-1 " + "  " = "-1   const..."
      expect(addedRow).toBeDefined()
      expect(removedRow.startsWith('\x1b[48;2;34;17;17m ')).toBe(true)
      expect(addedRow.startsWith('\x1b[48;2;17;34;17m ')).toBe(true)
      expect(removedRow).not.toContain('\x1b[48;2;68;34;34m')
      expect(addedRow).not.toContain('\x1b[48;2;34;68;34m')

      // 3) 显式配置 layout: 'unified' 时，即使宽屏 140 列也保持单栏；配置 splitMinWidth: 80 时 90 列触发双栏
      writeFileSync(
        join(dir, 'settings.json'),
        JSON.stringify({ '@jl-org/pi-exts': { diffHighlight: { layout: 'unified' } } }),
      )
      const unifiedReg = vi.fn()
      diffHighlight({ registerToolRenderer: unifiedReg } as unknown as ExtensionAPI)
      const unifiedWrapped = (unifiedReg.mock.calls[0]![0] as ToolRendererResolver)(
        'edit',
        () => createEditToolDefinition(process.cwd()) as unknown as ToolRenderers,
      )!
      const unifiedCtx = { ...ctx, state: {} }
      const unifiedCall = unifiedWrapped.renderCall!(unifiedCtx.args, darkTheme, unifiedCtx)
      unifiedWrapped.renderResult!(
        { content: [{ type: 'text', text: 'ok' }], details: { diff: '-1 a\n+1 b', firstChangedLine: 1 } },
        { expanded: false, isPartial: false },
        darkTheme,
        unifiedCtx,
      )
      const unifiedRow = unifiedCall.render(140).find((l) => stripTerminalSequences(l).includes('-1 a'))!
      expect(stripTerminalSequences(unifiedRow)).not.toContain('+1 b')

      writeFileSync(
        join(dir, 'settings.json'),
        JSON.stringify({ '@jl-org/pi-exts': { diffHighlight: { layout: 'auto', splitMinWidth: 80 } } }),
      )
      const customWidthReg = vi.fn()
      diffHighlight({ registerToolRenderer: customWidthReg } as unknown as ExtensionAPI)
      const customWidthWrapped = (customWidthReg.mock.calls[0]![0] as ToolRendererResolver)(
        'edit',
        () => createEditToolDefinition(process.cwd()) as unknown as ToolRenderers,
      )!
      const customWidthCtx = { ...ctx, state: {} }
      const customWidthCall = customWidthWrapped.renderCall!(customWidthCtx.args, darkTheme, customWidthCtx)
      customWidthWrapped.renderResult!(
        { content: [{ type: 'text', text: 'ok' }], details: { diff: '-1 a\n+1 b', firstChangedLine: 1 } },
        { expanded: false, isPartial: false },
        darkTheme,
        customWidthCtx,
      )
      const customSplitRow = customWidthCall.render(90).find((l) => stripTerminalSequences(l).includes('-1 a'))!
      expect(stripTerminalSequences(customSplitRow)).toContain('+1 b')
      expect(stripTerminalSequences(customSplitRow)).toContain('│')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
