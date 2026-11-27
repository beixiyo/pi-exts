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
  expect(live.render(90)).toHaveLength(1)
  expect(visible(live)).toContain(' ACP · 1 tool · running · 󰆍 sh')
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
  expect(visible(live)).toContain(' ACP · 2 tools · 1 failed')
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
  expect(archive.render(90)).toHaveLength(1)
  expect(visible(archive)).toContain(' ACP · 2 tools · 1 failed')
  click(archive)
  expect(visible(archive)).toContain('sh · Done')
  expect(visible(archive)).toContain('Read · Failed')
  click(archive)
  expect(archive.render(90)).toHaveLength(1)
  const expanded = renderToolSnapshot(snapshot, true, '.', theme)!
  expect(visible(expanded)).toContain('Hello')
  expect(expanded.render(20).every((line) => visibleWidth(line) <= 20)).toBe(true)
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
  for (let i = 1; i <= 18; i++) {
    view.update({ sessionUpdate: 'tool_call', toolCallId: String(i), kind: 'read', title: `File ${i} / end`, status: 'completed' })
  }
  let rows = 48
  let scrollable = true
  const group = renderToolSnapshot(view.take(), true, '.', theme, { terminalRows: () => rows, scrollable: () => scrollable })!
  const event = { x: 2, y: 2, screenX: 2, screenY: 2, width: 90, height: 22, shift: false, alt: false, ctrl: false } as const
  const first = group.render(90)
  expect(first).toHaveLength(22)
  expect(stripTerminalSequences(first[0]!)).toContain(' ACP · 18 tools')
  expect(first.slice(1).join('\n')).toContain('File 1 / end')
  expect(first.slice(1).join('\n')).not.toContain('File 18 / end')
  expect(group.handleMouse({ ...event, type: 'wheel', button: 'none', wheelDelta: 100 })?.handled).toBe(true)
  const last = group.render(90)
  expect(last).toHaveLength(22)
  expect(last[0]).toBe(first[0])
  expect(last.slice(1).join('\n')).toContain('File 18 / end')
  expect(group.handleMouse({ ...event, type: 'wheel', button: 'none', wheelDelta: 1 })).toBeUndefined()
  rows = 25
  const resized = group.render(90)
  expect(resized).toHaveLength(15)
  expect(resized[0]).toBe(first[0])
  group.handleMouse({ ...event, height: 15, type: 'wheel', button: 'none', wheelDelta: 100 })
  expect(group.render(90).slice(1).join('\n')).toContain('File 18 / end')
  scrollable = false
  const regular = group.render(90).join('\n')
  expect(regular).toContain('File 1 / end')
  expect(regular).toContain('File 18 / end')
  expect(regular).not.toContain('scroll for more')
  group.handleMouse({ ...event, type: 'click', button: 'left', y: 0, screenY: 0 })
  expect(group.render(90)).toHaveLength(1)
  expect(stripTerminalSequences(group.render(90)[0]!)).toContain(' ACP · 18 tools')
})
