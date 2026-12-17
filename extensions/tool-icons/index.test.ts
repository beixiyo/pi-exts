import {
  type CodemodeToolDetails,
  createCodemodeExtension,
  createEditToolDefinition,
  type ExtensionAPI,
  getMarkdownTheme,
  initTheme,
  type MarkdownTransformer,
  type MarkdownTransformerOptions,
  type Theme,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Markdown, stripTerminalSequences, Text, visibleWidth } from '@earendil-works/pi-tui'
import { expect, it, vi } from 'vitest'
import { toolIcon } from '../../lib/tool-icons'
import toolIcons from './index'

it('原生工具使用 vv-icons 数据源，识别特定命令与特殊文件名，未知命令回退为终端 sh', () => {
  vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
  try {
    const registerToolRenderer = vi.fn()
    toolIcons({ registerToolRenderer, registerMarkdownTransformer: vi.fn() } as unknown as ExtensionAPI)
    const resolver = registerToolRenderer.mock.calls[0]![0]
    const renderResult = vi.fn()
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme
    const wrapped = resolver('bash', () => ({
      renderCall: ({ command }: { command: string }) => new Text(`\x1b[1m$ ${command}\x1b[22m`, 0, 0),
      renderResult,
    })) as ToolDefinition
    expect(wrapped.renderResult).toBe(renderResult)
    const render = (command: string) => wrapped.renderCall!({ command }, theme, {} as Parameters<NonNullable<ToolDefinition['renderCall']>>[2])
    const plain = (command: string) => stripTerminalSequences(render(command).render(80).join('\n'))

    const node = render('node app.mjs')
    expect(node.render(80).join('\n')).toContain('\x1b[33m')
    expect(plain('node app.mjs')).toContain(' node app.mjs')
    expect(plain('node app.mjs')).not.toContain(' sh ')
    expect(node.render(8).every((line) => visibleWidth(line) <= 8)).toBe(true)

    expect(render('python3 script.py').render(80).join('\n')).toContain('\x1b[32m')
    expect(plain('gh status')).toContain(' gh status')
    expect(plain('git status -sb')).toContain(' git status -sb')
    expect(plain('bun run demo.ts')).toContain(' bun run demo.ts')
    expect(plain('pnpm i 2>&1')).toContain(' pnpm i 2>&1')
    expect(plain('pnpx vitest run')).toContain(' pnpx vitest run')
    expect(plain('npx tsc --noEmit')).toContain(' npx tsc --noEmit')
    expect(plain('yarn build')).toContain(' yarn build')
    expect(plain('vitest run')).toContain(' vitest run')

    // 剥离 cd / export / 注释 / 内联环境变量前缀
    expect(plain('cd /Users/es/project && pnpm i 2>&1')).toContain(' cd /Users/es/project && pnpm i 2>&1')
    expect(plain('cd "dir with && spaces" && bun run build')).toContain(' cd "dir with && spaces" && bun run build')
    expect(plain('# prepare\ncd packages/app\nCI=1 pnpm test')).toContain(' # prepare')
    expect(plain('export NODE_ENV=production; npm run build')).toContain(' export NODE_ENV=production; npm run build')
    expect(plain('env FOO="a && b" bun test')).toContain(' env FOO="a && b" bun test')

    // 未识别的主命令保留终端图标与 sh 标记，且引号内的 && 不误判
    expect(plain('echo gh')).toContain('󰆍 sh echo gh')
    expect(plain('echo "foo && pnpm i"')).toContain('󰆍 sh echo "foo && pnpm i"')

    // 文件工具接入 vv-icons files.json（含 brace 展开）
    const wrappedRead = resolver('read', () => ({
      renderCall: ({ path }: { path: string }) => new Text(`Read ${path}`, 0, 0),
      renderResult,
    })) as ToolDefinition
    const renderRead = (path: string) =>
      stripTerminalSequences(
        wrappedRead.renderCall!({ path }, theme, {} as Parameters<NonNullable<ToolDefinition['renderCall']>>[2]).render(80).join('\n'),
      )
    expect(renderRead('/repo/AGENTS.md')).toContain(' Read /repo/AGENTS.md')
    expect(renderRead('/repo/tsconfig.app.json')).toContain(' Read /repo/tsconfig.app.json')
    expect(renderRead('/repo/pnpm-lock.yaml')).toContain(' Read /repo/pnpm-lock.yaml')

    const ask = resolver('ask_user', () => undefined) as ToolDefinition
    const askHeader = ask.renderCall!({}, theme, {} as Parameters<NonNullable<ToolDefinition['renderCall']>>[2])
    expect(stripTerminalSequences(askHeader.render(80)[0]!).trimEnd()).toBe('? ask_user')
  }
  finally {
    vi.unstubAllEnvs()
  }
})

it('回复里的围栏代码块显示彩色语言图标，原生代码高亮不变', () => {
  vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
  try {
    const registerMarkdownTransformer = vi.fn<(transform: MarkdownTransformer, options: MarkdownTransformerOptions) => void>()
    toolIcons({ registerToolRenderer: vi.fn(), registerMarkdownTransformer } as unknown as ExtensionAPI)
    const [decorate, options] = registerMarkdownTransformer.mock.calls[0]!
    expect(options.messageTypes).toEqual(['assistant'])
    const width = 80
    const transform = (markdown: string, isStreaming = false) =>
      decorate(markdown, {
        messageType: 'assistant',
        availableWidth: width,
        isStreaming,
      })
    initTheme('dark')
    const render = (markdown: string) => new Markdown(markdown, 0, 0, getMarkdownTheme()).render(width)
    const plain = (line: string) => stripTerminalSequences(line).trimEnd()
    const source = '示例\n```js\nconst value = 42\n```'
    const before = render(source)
    const after = render(transform(source))
    expect(after.map(plain)).toEqual(expect.arrayContaining(['示例', ' js', '```js', '  const value = 42']))
    expect(after.find((line) => plain(line) === ' js')).toContain('\x1b[33m\x1b[39m')
    expect(after.slice(after.findIndex((line) => plain(line) === '```js'))).toEqual(
      before.slice(before.findIndex((line) => plain(line) === '```js')),
    )

    const streaming = '~~~py\nprint(42)'
    expect(render(transform(streaming, true)).find((line) => plain(line) === ' py')).toContain('\x1b[32m\x1b[39m')
    expect(transform('~~~py', true)).toBe('~~~py')
    expect(render(transform('```d.ts\nexport {}\n```')).map(plain)).toContain(' d.ts')

    const filetypes =
      '```JavaScript\nlet x = 1\n```\n```python\nprint(42)\n```\n```rust\nfn main() {}\n```\n```kotlin\nval x = 1\n```\n```dockerfile\nFROM scratch\n```'
    const filetypeLines = render(transform(filetypes))
    expect(filetypeLines.find((line) => plain(line) === ' JavaScript')).toContain('\x1b[33m\x1b[39m')
    expect(filetypeLines.find((line) => plain(line) === ' python')).toContain('\x1b[32m\x1b[39m')
    expect(filetypeLines.map(plain)).toContain(' rust')
    expect(filetypeLines.find((line) => plain(line) === ' kotlin')).toContain('\x1b[95m\x1b[39m')
    expect(filetypeLines.find((line) => plain(line) === '󰡨 dockerfile')).toContain('\x1b[34m󰡨\x1b[39m')
    expect(transform('行内 `js`\n\n```unknown\nfoo\n```\n\n```\nbar\n```')).toBe('行内 `js`\n\n```unknown\nfoo\n```\n\n```\nbar\n```')
    const example = '````md\n```js\nconst demo = 1\n```\n````\n```js\nconst actual = 2\n```'
    expect(render(transform(example)).map(plain).filter((line) => line.includes(''))).toEqual([' js'])

    const hiddenFence = '<!--\r\n```js\r\n-->\r\n```js\r\nconst actual = 2\r\n```'
    expect(stripTerminalSequences(transform(hiddenFence))).toBe(
      '<!--\r\n```js\r\n-->\r\n\r\n js\r\n```js\r\nconst actual = 2\r\n```',
    )
  }
  finally {
    vi.unstubAllEnvs()
  }
})

it('codemode 标题随原生结果更新，使用同一个图标的工具只占一个位置', () => {
  vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
  try {
    const registerToolRenderer = vi.fn()
    const registerTool = vi.fn()
    const pi = { on: vi.fn(), registerToolRenderer, registerTool, registerMarkdownTransformer: vi.fn() } as unknown as ExtensionAPI
    initTheme('dark')
    createCodemodeExtension()(pi)
    toolIcons(pi)

    const original = registerTool.mock.calls[0]![0] as ToolDefinition
    const resolve = registerToolRenderer.mock.calls[0]![0]
    const wrapped = resolve('codemode', () => original) as ToolDefinition
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme
    const context = { state: {}, expanded: true } as Parameters<NonNullable<ToolDefinition['renderCall']>>[2]
    const args = { code: 'text(1)' }
    const call = wrapped.renderCall!(args, theme, context)
    const plain = (line: string) => stripTerminalSequences(line).trimEnd()
    const title = () => plain(call.render(80)[0]!)
    const result = (names: string[], isPartial: boolean) =>
      wrapped.renderResult!(
        {
          content: [{ type: 'text', text: 'Script output' }],
          details: { calls: names.map((name, i) => ({ id: String(i), name, args: '', status: 'ok' })) } satisfies CodemodeToolDetails,
        },
        { expanded: true, isPartial },
        theme,
        context,
      )

    expect(title()).toBe('codemode')
    const names = ['read', 'write', 'bash', 'grep', 'custom_tool', 'ls', 'fetch']
    result(names, true)
    expect(title()).toBe('codemode  󰈔 󰆍   󰉋 ')

    result([...names, 'edit'], true)
    expect(title()).toBe('codemode  󰈔 󰆍   󰉋 ')

    const output = result([...names, 'edit', 'ask_user'], false)
    expect(title()).toBe('codemode  󰈔 󰆍   󰉋  ...')
    expect(call.render(80).slice(1).map(plain)).toContain('text(1)')
    expect(call.render(8).map(plain)[0]).toBe('codemode')
    expect(output.render(80).map(plain)).toEqual(expect.arrayContaining(['✓ custom_tool', 'Script output']))

    const nextCall = wrapped.renderCall!(args, theme, { ...context, lastComponent: call })
    expect(plain(nextCall.render(80)[0]!)).toBe(title())
    const otherCall = wrapped.renderCall!(args, theme, { ...context, state: {} })
    expect(plain(otherCall.render(80)[0]!)).toBe('codemode')
  }
  finally {
    vi.unstubAllEnvs()
  }
})

it('renderShell 为 self 的内置 edit 在 Box 首行标题前显示文件图标，renderResult 重建后不丢失', () => {
  vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
  try {
    const registerToolRenderer = vi.fn()
    toolIcons({ registerToolRenderer, registerMarkdownTransformer: vi.fn() } as unknown as ExtensionAPI)
    const resolve = registerToolRenderer.mock.calls[0]![0]
    const original = createEditToolDefinition(process.cwd())
    const wrapped = resolve('edit', () => original) as ToolDefinition
    expect(wrapped.renderShell).toBe('self')

    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as Theme
    const context = {
      state: {},
      cwd: process.cwd(),
      outputPad: 1,
      expanded: false,
      argsComplete: false,
      isPartial: false,
      isError: false,
      args: { path: 'src/app.ts', edits: [{ oldText: 'a', newText: 'b' }] },
      invalidate: vi.fn(),
    } as unknown as Parameters<NonNullable<ToolDefinition['renderCall']>>[2]

    const plainLines = (component: ReturnType<NonNullable<ToolDefinition['renderCall']>>) =>
      component.render(80).map((line) => stripTerminalSequences(line).trimEnd())

    const tsGlyph = toolIcon('edit', 'src/app.ts')!.glyph
    const pkgGlyph = toolIcon('edit', 'package.json')!.glyph

    const call = wrapped.renderCall!(context.args, theme, context)
    expect(plainLines(call)[0]).toBe('')
    expect(plainLines(call)[1]).toBe(` ${tsGlyph} edit src/app.ts`)

    // renderResult 就地重建 Box 子组件但不重调 renderCall，图标仍保留在标题行且 diff 不多缩进
    wrapped.renderResult!(
      {
        content: [{ type: 'text', text: 'Updated' }],
        details: { diff: '- 1 a\n+ 1 b', firstChangedLine: 1 },
      },
      { expanded: false, isPartial: false },
      theme,
      context,
    )
    const afterResult = plainLines(call)
    expect(afterResult[0]).toBe('')
    expect(afterResult[1]).toBe(` ${tsGlyph} edit src/app.ts`)
    expect(afterResult.some((line) => line.includes('+ 1 b'))).toBe(true)

    // 复用 lastComponent 切换到不同文件时同步更新图标
    const nextArgs = { path: 'package.json', edits: [{ oldText: '1', newText: '2' }] }
    const nextCall = wrapped.renderCall!(nextArgs, theme, { ...context, lastComponent: call, args: nextArgs })
    expect(plainLines(nextCall)[1]).toBe(` ${pkgGlyph} edit package.json`)
  }
  finally {
    vi.unstubAllEnvs()
  }
})
