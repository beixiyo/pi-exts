import type { ExtensionAPI, Theme, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences, Text, visibleWidth } from '@earendil-works/pi-tui'
import { expect, it, vi } from 'vitest'
import toolIcons from './index'

it('原生工具保留输出渲染器，用不同颜色和图标装饰命令首行', () => {
  vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
  try {
    const registerToolRenderer = vi.fn()
    toolIcons({ registerToolRenderer } as unknown as ExtensionAPI)
    const resolver = registerToolRenderer.mock.calls[0]![0]
    const renderResult = vi.fn()
    const theme = { fg: (_color: string, text: string) => text } as Theme
    const wrapped = resolver('bash', () => ({
      renderCall: ({ command }: { command: string }) => new Text(`\x1b[1m$ ${command}\x1b[22m`, 0, 0),
      renderResult,
    })) as ToolDefinition
    expect(wrapped.renderResult).toBe(renderResult)
    const render = (command: string) => wrapped.renderCall!({ command }, theme, {} as Parameters<NonNullable<ToolDefinition['renderCall']>>[2])
    const node = render('node app.mjs')
    expect(node.render(80).join('\n')).toContain('\x1b[33m')
    expect(stripTerminalSequences(node.render(80).join('\n'))).toContain(' sh node app.mjs')
    expect(node.render(8).every((line) => visibleWidth(line) <= 8)).toBe(true)
    expect(render('python3 script.py').render(80).join('\n')).toContain('\x1b[32m')
    expect(stripTerminalSequences(render('gh status').render(80).join('\n'))).toContain(' sh gh status')
    expect(stripTerminalSequences(render('echo gh').render(80).join('\n'))).toContain('󰆍 sh echo gh')
    expect(stripTerminalSequences(render('bun run demo.ts').render(80).join('\n'))).toContain(' sh bun run demo.ts')
  }
  finally {
    vi.unstubAllEnvs()
  }
})
