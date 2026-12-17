import { initTheme, type Theme } from '@earendil-works/pi-coding-agent'
import { type Component, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { expect, it } from 'vitest'
import { createAcpToolView, renderLiveTools, renderToolSnapshot } from './tool-view'

it('实时与归档默认只占一行，点击展开同一组工具，增量更新不重置展开状态', () => {
  initTheme('dark', false)
  const theme = { fg: (_color: string, text: string) => text } as Theme
  const view = createAcpToolView()
  const live = renderLiveTools(view, () => true, false, '.', theme)
  const visible = (component: Component) => stripTerminalSequences(component.render(90).join('\n'))
  const click = (component: Component) => {
    const coordinates = { button: 'left', x: 4, y: 0, screenX: 4, screenY: 0, width: 90, height: 1, shift: false, alt: false, ctrl: false } as const
    expect(component.handleMouse?.({ ...coordinates, type: 'press' })?.handled).toBe(true)
    expect(component.handleMouse?.({ ...coordinates, type: 'click' })?.handled).toBe(true)
  }
  view.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'shell',
    kind: 'execute',
    title: 'printf hello',
    status: 'in_progress',
    rawInput: { token: 'never-save' },
  })
  expect(live.render(90)).toHaveLength(3)
  expect(visible(live)).toContain('▎  ◐ ACP · 1 tool · running · 󰆍 sh')
  click(live)
  expect(visible(live)).toContain('sh · Running')
  view.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'shell',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Hello\x1b[31m' } },
    ],
  })
  view.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'read',
    kind: 'read',
    title: 'src/很长的文件路径.ts',
    status: 'failed',
    locations: [{ path: 'src/很长的文件路径.ts' }],
  })
  expect(visible(live)).toContain('▎  ✗ ACP · 2 tools · 1 failed')
  expect(visible(live)).toContain('sh · Done')
  expect(visible(live)).toContain(' Read · Failed')

  const lines = live.render(90)
  const y = lines.findIndex((line) => stripTerminalSequences(line).includes('sh · Done'))
  expect(
    live.handleMouse({ type: 'click', button: 'left', x: 4, y, screenX: 4, screenY: y, width: 90, height: lines.length, shift: false, alt: false, ctrl: false })
      ?.handled,
  ).toBe(true)
  expect(visible(live)).toContain('Hello')
  view.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', title: 'updated read' })
  expect(visible(live)).toContain('updated read')
  expect(visible(live)).toContain('Hello')
  const snapshot = view.take()
  expect(JSON.stringify(snapshot)).not.toMatch(/never-save|\\u001b/)
  const archive = renderToolSnapshot(snapshot, false, '.', theme)!
  expect(archive.render(90)).toHaveLength(3)
  expect(visible(archive)).toContain('▎  ✗ ACP · 2 tools · 1 failed')
  click(archive)
  expect(visible(archive)).toContain('sh · Done')
  expect(visible(archive)).toContain('Read · Failed')
  click(archive)
  expect(archive.render(90)).toHaveLength(3)
  const expanded = renderToolSnapshot(snapshot, true, '.', theme)!
  expect(visible(expanded)).toContain('Hello')
  expect(expanded.render(20).every((line) => visibleWidth(line) <= 20)).toBe(true)
})

it('折叠条与展开清单使用全宽背景色齐边铺满，失败时切换错误底色', () => {
  initTheme('dark', false)
  const bgTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    getBgAnsi: (token: string) => token === 'toolErrorBg' ? '\x1b[48;2;51;32;42m' : token === 'selectedBg' ? '\x1b[48;2;49;50;68m' : '\x1b[48;2;34;34;54m',
  } as unknown as Theme
  const view = createAcpToolView()
  view.update({ sessionUpdate: 'tool_call', toolCallId: '1', kind: 'read', title: 'a.ts', status: 'completed' })
  view.update({ sessionUpdate: 'tool_call', toolCallId: '2', kind: 'execute', title: 'pnpm test', status: 'completed' })
  const okGroup = renderToolSnapshot(view.snapshot(), true, '.', bgTheme)!
  const okLines = okGroup.render(60)
  expect(okLines[0]).toContain('\x1b[48;2;49;50;68m')
  expect(okLines[1]).toContain('\x1b[48;2;49;50;68m')
  expect(okLines[1]!.endsWith('\x1b[49m')).toBe(true)
  expect(visibleWidth(okLines[1]!)).toBe(60)
  expect(okLines[2]).toContain('\x1b[48;2;49;50;68m')
  expect(okLines[3]).toContain('\x1b[48;2;34;34;54m')
  expect(visibleWidth(okLines[3]!)).toBe(60)

  view.update({ sessionUpdate: 'tool_call_update', toolCallId: '2', status: 'failed' })
  const errGroup = renderToolSnapshot(view.take(), false, '.', bgTheme)!
  expect(errGroup.render(60)[1]).toContain('\x1b[48;2;51;32;42m')
})

it('Shell 用语言或 GitHub 图标，快照仅保存命令分类', () => {
  initTheme('dark', false)
  const theme = { fg: (_color: string, text: string) => text } as Theme
  const view = createAcpToolView()
  view.update({
    sessionUpdate: 'tool_call',
    toolCallId: '1',
    kind: 'execute',
    title: 'Run script',
    rawInput: { command: 'node --private-argument' },
    status: 'completed',
  })
  view.update({ sessionUpdate: 'tool_call', toolCallId: '2', kind: 'execute', title: 'python3.12 demo.py', status: 'completed' })
  view.update({ sessionUpdate: 'tool_call', toolCallId: '3', kind: 'execute', title: 'gh pr list', status: 'in_progress' })
  const snapshot = view.take()!
  expect(JSON.stringify(snapshot)).not.toContain('private-argument')
  const group = renderToolSnapshot(snapshot, true, '.', theme)!.render(90).join('\n')
  expect(group).toContain('\x1b[33m')
  expect(group).toContain('\x1b[32m')
  const visible = stripTerminalSequences(group)
  expect(visible).toContain(' gh pr list')
  expect(visible).toContain(' python3.12 demo.py · Done')
  expect(visible).not.toContain(' sh')
})

it('展开大量工具时限制高度，滚轮可看最后一条且标题仍能收起', () => {
  initTheme('dark', false)
  const theme = { fg: (_color: string, text: string) => text } as Theme
  const view = createAcpToolView()
  for (let i = 1; i <= 25; i++) {
    view.update({ sessionUpdate: 'tool_call', toolCallId: String(i), kind: 'read', title: `File ${i} / end`, status: 'completed' })
  }
  let rows = 48
  let scrollable = true
  const group = renderToolSnapshot(view.take(), true, '.', theme, { terminalRows: () => rows, scrollable: () => scrollable })!
  const event = { x: 2, y: 4, screenX: 2, screenY: 4, width: 90, height: 24, shift: false, alt: false, ctrl: false } as const
  const first = group.render(90)
  expect(first).toHaveLength(24)
  expect(stripTerminalSequences(first[1]!)).toContain('▎  ✓ ACP · 25 tools')
  expect(first.slice(3).join('\n')).toContain('File 1 / end')
  expect(first.slice(3).join('\n')).not.toContain('File 25 / end')
  expect(group.handleMouse({ ...event, type: 'wheel', button: 'none', wheelDelta: 100 })?.handled).toBe(true)
  const last = group.render(90)
  expect(last).toHaveLength(24)
  expect(last[1]).toBe(first[1])
  expect(last.slice(3).join('\n')).toContain('File 25 / end')
  expect(group.handleMouse({ ...event, type: 'wheel', button: 'none', wheelDelta: 1 })).toBeUndefined()
  rows = 25
  const resized = group.render(90)
  expect(resized).toHaveLength(17)
  expect(resized[1]).toBe(first[1])
  group.handleMouse({ ...event, height: 17, type: 'wheel', button: 'none', wheelDelta: 100 })
  expect(group.render(90).slice(3).join('\n')).toContain('File 25 / end')
  scrollable = false
  const regular = group.render(90).join('\n')
  expect(regular).toContain('File 1 / end')
  expect(regular).toContain('File 25 / end')
  expect(regular).not.toContain('scroll for more')
  group.handleMouse({ ...event, type: 'click', button: 'left', y: 1, screenY: 1 })
  expect(group.render(90)).toHaveLength(3)
  expect(stripTerminalSequences(group.render(90)[1]!)).toContain('▎  ✓ ACP · 25 tools')
})
