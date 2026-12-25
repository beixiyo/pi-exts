import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { type Component, stripTerminalSequences, type TUI, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULTS, loadConfig } from './config'
import { collectSessionChanges } from './diff'
import { extractAcpDiffs, registerChangesExtension } from './index'
import type { TurnChangesEntryData } from './store'
import { CHANGES_TURN_ENTRY, renderTurnChangesBar } from './turn-bar'
import { createChangesViewerComponent } from './viewer'

const dirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as Theme

function mouseEvent(
  type: TuiMouseEvent['type'],
  y: number,
  height: number,
  width: number,
  options: { button?: TuiMouseEvent['button']; wheelDelta?: number; x?: number } = {},
): TuiMouseEvent {
  const x = options.x ?? 2
  return {
    type,
    button: options.button ?? 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...(options.wheelDelta !== undefined ? { wheelDelta: options.wheelDelta } : {}),
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('changes 配置继承 diffHighlight 布局项', () => {
  it('未单独配置 diffLayout / splitMinWidth 时默认继承 diffHighlight，显式配置时可独立覆写', () => {
    const agentDir = makeTempDir('pi-changes-cfg-')
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        '@jl-org/pi-exts': {
          diffHighlight: { layout: 'unified', splitMinWidth: 132 },
        },
      }),
      'utf8',
    )
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir)

    const inherited = loadConfig()
    expect(inherited.diffLayout).toBe('unified')
    expect(inherited.splitMinWidth).toBe(132)

    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        '@jl-org/pi-exts': {
          diffHighlight: { layout: 'unified', splitMinWidth: 132 },
          changes: { diffLayout: 'split', splitMinWidth: 96 },
        },
      }),
      'utf8',
    )

    const overridden = loadConfig()
    expect(overridden.diffLayout).toBe('split')
    expect(overridden.splitMinWidth).toBe(96)
  })
})

describe('每轮底部折叠条与扩展生命周期集成', () => {
  it('每轮结束后在底部追加仅含该轮净改动的折叠条，点击原地展开并按宽度自适应双栏/单栏 diff', async () => {
    const rootDir = makeTempDir('pi-changes-ext-root-')
    const workDir = makeTempDir('pi-changes-ext-work-')
    const fileA = join(workDir, 'a.ts')
    const fileB = join(workDir, 'b.ts')
    const fileC = join(workDir, 'c.ts')
    writeFileSync(fileA, 'const a = 1\n', 'utf8')
    writeFileSync(fileC, 'const c = 1\n', 'utf8')

    const listeners = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>()
    const eventBus = new Map<string, Array<(payload: unknown) => void>>()
    const appendedEntries: Array<{ type: string; data: unknown }> = []
    const entryRenderers = new Map<string, (entry: { data?: unknown }, opts: { expanded: boolean }, theme: Theme) => Component | undefined>()
    const commands = new Map<string, {
      handler: (args: string, ctx: ExtensionContext) => Promise<void>
      getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null
    }>()
    const notifications: string[] = []

    const ctx = {
      cwd: workDir,
      hasUI: false,
      mode: 'tui',
      isProjectTrusted: () => false,
      sessionManager: {
        getSessionId: () => 'session-main',
      },
      ui: {
        notify: (msg: string) => notifications.push(msg),
      },
    } as unknown as ExtensionContext

    const pi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {}
      },
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const list = eventBus.get(name) ?? []
          list.push(fn)
          eventBus.set(name, list)
          return () => {}
        },
      },
      appendEntry(type: string, data: unknown) {
        appendedEntries.push({ type, data })
      },
      registerEntryRenderer(type: string, renderer: (entry: { data?: unknown }, opts: { expanded: boolean }, theme: Theme) => Component | undefined) {
        entryRenderers.set(type, renderer)
      },
      registerCommand(name: string, def: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>
        getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null
      }) {
        commands.set(name, def)
      },
    } as unknown as ExtensionAPI

    const { store } = registerChangesExtension(pi, DEFAULTS, { storeOptions: { rootDir } })
    const emit = (name: string, payload: unknown) => {
      for (const fn of listeners.get(name) ?? []) fn(payload, ctx)
    }

    emit('session_start', { type: 'session_start', reason: 'startup' })

    // 第 1 轮：纯聊天无文件改动 -> 不插任何底部折叠条
    emit('agent_start', { type: 'agent_start' })
    emit('agent_end', { type: 'agent_end' })
    expect(appendedEntries).toHaveLength(0)

    // 第 2 轮：同时通过原生 edit、codemode 嵌套 write、ACP diff 改 3 个文件
    emit('agent_start', { type: 'agent_start' })
    emit('tool_call', { type: 'tool_call', toolCallId: 'c1', toolName: 'edit', input: { path: 'a.ts' } })
    writeFileSync(fileA, 'const a = 2\n', 'utf8')
    emit('tool_execution_end', { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'edit', isError: false })

    emit('tool_call', { type: 'tool_call', toolCallId: 'cm1/1', parentToolCallId: 'cm1', toolName: 'write', input: { path: 'b.ts' } })
    writeFileSync(fileB, 'export const b = true\n', 'utf8')
    emit('tool_execution_end', { type: 'tool_execution_end', toolCallId: 'cm1/1', parentToolCallId: 'cm1', toolName: 'write', isError: false })

    writeFileSync(fileC, 'const c = 99\n', 'utf8')
    for (const fn of eventBus.get('acp:session-update') ?? []) {
      fn({
        agentId: 'agy',
        cwd: workDir,
        sessionId: 'remote-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'acp-1',
          content: [{ type: 'diff', path: fileC, oldText: 'const c = 1\n', newText: 'const c = 99\n' }],
        },
      })
    }
    emit('agent_end', { type: 'agent_end' })

    expect(appendedEntries).toHaveLength(1)
    expect(appendedEntries[0]!.type).toBe(CHANGES_TURN_ENTRY)
    const turn2Data = appendedEntries[0]!.data as TurnChangesEntryData
    // 写入 session JSONL 的 entry 仅含轻量摘要，不含 diff 正文
    expect(turn2Data.files.map((f) => f.displayPath).sort()).toEqual(['a.ts', 'b.ts', 'c.ts'])
    expect('diffText' in (turn2Data.files[0] as unknown as Record<string, unknown>)).toBe(false)

    // 第 3 轮：仅修改 a.ts（2 → 3），底部的折叠条只显示本轮这 1 个文件
    emit('agent_start', { type: 'agent_start' })
    emit('tool_call', { type: 'tool_call', toolCallId: 'c2', toolName: 'edit', input: { path: 'a.ts' } })
    writeFileSync(fileA, 'const a = 3\n', 'utf8')
    emit('tool_execution_end', { type: 'tool_execution_end', toolCallId: 'c2', toolName: 'edit', isError: false })
    emit('agent_end', { type: 'agent_end' })

    expect(appendedEntries).toHaveLength(2)
    const turn3Data = appendedEntries[1]!.data as TurnChangesEntryData
    expect(turn3Data.files.map((f) => f.displayPath)).toEqual(['a.ts'])

    // 通过注册的 entryRenderer 渲染第 2 轮（多文件）折叠条：第 1 层 → 点开第 2 层清单 → 点开第 3 层自适应双栏/单栏 diff
    const renderer = entryRenderers.get(CHANGES_TURN_ENTRY)!
    const barMulti = renderer({ data: turn2Data }, { expanded: false }, plainTheme)!
    const collapsed = barMulti.render(120)
    expect(collapsed).toHaveLength(3)
    expect(stripTerminalSequences(collapsed[1]!)).toContain('3 files changed')

    // press 不拦截拖拽，左键 click 展开第 2 层文件清单
    expect(barMulti.handleMouse?.(mouseEvent('press', 1, 3, 120))).toBeUndefined()
    expect(barMulti.handleMouse?.(mouseEvent('click', 1, 3, 120))?.handled).toBe(true)
    const listLines = barMulti.render(120)
    const aRowY = listLines.findIndex((line) => stripTerminalSequences(line).includes('a.ts') && !stripTerminalSequences(line).includes('3 files changed'))
    expect(aRowY).toBeGreaterThanOrEqual(3)

    // 点击 a.ts 行展开第 3 层：宽屏 120 列渲染双栏 diff（含中间 │ 且精确展示第 2 轮的 1→2，而非第 3 轮的 2→3！）
    expect(barMulti.handleMouse?.(mouseEvent('click', aRowY, listLines.length, 120))?.handled).toBe(true)
    const wideExpanded = barMulti.render(120)
    expect(wideExpanded.every((line) => visibleWidth(line) <= 120)).toBe(true)
    const wideDiffLine = wideExpanded
      .map((l) => stripTerminalSequences(l))
      .find((l) => l.includes('-1 const a = 1'))!
    expect(wideDiffLine).toContain('+1 const a = 2')
    expect(wideDiffLine).not.toContain('const a = 3')

    // 同一组件在窄屏 70 列自动切为单栏 diff（-1 和 +1 不再并排同一行）
    const narrowExpanded = barMulti.render(70)
    expect(narrowExpanded.every((line) => visibleWidth(line) <= 70)).toBe(true)
    const narrowOldLine = narrowExpanded.map((l) => stripTerminalSequences(l)).find((l) => l.includes('-1 const a = 1'))!
    expect(narrowOldLine).not.toContain('+1 const a = 2')

    // 第 3 轮单文件折叠条：点标题条一步直接展开该文件（2 → 3），点代码区不折叠，点行号左轨直接收起
    const barSingle = renderer({ data: turn3Data }, { expanded: false }, plainTheme)!
    expect(stripTerminalSequences(barSingle.render(120)[1]!)).toContain('a.ts')
    expect(barSingle.handleMouse?.(mouseEvent('click', 1, 3, 120))?.handled).toBe(true)
    const turn3Lines = barSingle.render(120)
    const turn3ExpandedText = stripTerminalSequences(turn3Lines.join('\n'))
    expect(turn3ExpandedText).toContain('-1 const a = 2')
    expect(turn3ExpandedText).toContain('+1 const a = 3')
    const diffRowY = turn3Lines.findIndex((line) => stripTerminalSequences(line).includes('-1 const a = 2'))
    expect(diffRowY).toBeGreaterThanOrEqual(3)
    expect(barSingle.handleMouse?.(mouseEvent('click', diffRowY, turn3Lines.length, 120, { x: 10 }))).toBeUndefined()
    expect(barSingle.handleMouse?.(mouseEvent('click', diffRowY, turn3Lines.length, 120, { x: 0 }))?.handled).toBe(true)
    expect(barSingle.render(120)).toHaveLength(3)

    // 多文件展开态：点代码区不折叠，点行号左轨收起该文件回到清单态
    const multiDiffRowY = wideExpanded.findIndex((line) => stripTerminalSequences(line).includes('-1 const a = 1'))
    expect(multiDiffRowY).toBeGreaterThan(aRowY)
    expect(barMulti.handleMouse?.(mouseEvent('click', multiDiffRowY, wideExpanded.length, 120, { x: 12 }))).toBeUndefined()
    expect(barMulti.handleMouse?.(mouseEvent('click', multiDiffRowY, wideExpanded.length, 120, { x: 1 }))?.handled).toBe(true)
    const afterMultiCollapse = barMulti.render(120).map((l) => stripTerminalSequences(l))
    expect(afterMultiCollapse.join('\n')).not.toContain('-1 const a = 1')
    // 刚收起的 a.ts 保留强调竖轨 ┃ 与 ● 锚点，方便布局回弹后一眼定位
    const collapsedARow = afterMultiCollapse.find((l) => l.includes('a.ts') && !l.includes('3 files changed'))!
    expect(collapsedARow).toContain('┃')
    expect(collapsedARow).toContain('●')
    // 点开并收起 b.ts 后，b.ts 成为最新锚点 ●，之前看过的 a.ts 降级为已阅 ✓
    const bRowY = afterMultiCollapse.findIndex((l) => l.includes('b.ts') && !l.includes('3 files changed'))
    expect(bRowY).toBeGreaterThanOrEqual(3)
    expect(barMulti.handleMouse?.(mouseEvent('click', bRowY, afterMultiCollapse.length, 120))?.handled).toBe(true)
    const afterBOpen = barMulti.render(120)
    const bOpenRowY = afterBOpen.findIndex((l) => stripTerminalSequences(l).includes('b.ts') && !stripTerminalSequences(l).includes('3 files changed'))
    expect(barMulti.handleMouse?.(mouseEvent('click', bOpenRowY, afterBOpen.length, 120))?.handled).toBe(true)
    const afterBCollapse = barMulti.render(120).map((l) => stripTerminalSequences(l))
    expect(afterBCollapse.find((l) => l.includes('b.ts') && !l.includes('3 files changed'))).toContain('●')
    expect(afterBCollapse.find((l) => l.includes('a.ts') && !l.includes('3 files changed'))).toContain('✓')

    // /changes 命令状态与清理
    const cmd = commands.get('changes')!
    expect(cmd.getArgumentCompletions?.('c')?.map((x) => x.value)).toEqual(['clear'])
    await cmd.handler('status', ctx)
    expect(notifications.at(-1)).toContain('3 session file(s)')
    expect(notifications.at(-1)).toContain('1 in last turn')

    // 成功执行写入但内容未变：只清 Last turn，不影响历史及会话累计改动
    emit('agent_start', {})
    emit('tool_call', { toolCallId: 'same', toolName: 'write', input: { path: '@a.ts' } })
    emit('tool_execution_end', { toolCallId: 'same', toolName: 'write', isError: false })
    emit('agent_end', {})
    expect(appendedEntries).toHaveLength(2)
    expect(store.readLastTurnArchive()).toBeUndefined()
    expect(store.readTurnArchive('session-main', turn3Data.turnId)).toBeDefined()
    await cmd.handler('status', ctx)
    expect(notifications.at(-1)).toContain('0 in last turn')

    emit('agent_start', {})
    emit('tool_call', { toolCallId: 'later', toolName: 'write', input: { path: '@a.ts' } })
    writeFileSync(fileA, 'const a = 4\n')
    emit('tool_execution_end', { toolCallId: 'later', toolName: 'write', isError: false })
    emit('agent_end', {})
    expect(store.readLastTurnArchive()?.files[fileA]?.diffText).toContain('+1 const a = 4')
    emit('agent_start', {})
    emit('agent_end', {})
    expect(store.readLastTurnArchive()).toBeUndefined()
    expect(appendedEntries).toHaveLength(3)

    await cmd.handler('clear', ctx)
    expect(collectSessionChanges(store, workDir, DEFAULTS)).toEqual([])
  })

  it('底部折叠条支持长 diff 滚轮滚动，缓存过期被清理时优雅降级不抛错', () => {
    const longDiff = Array.from({ length: 30 }, (_, i) => `+${String(i + 1).padStart(2, ' ')} line-${i + 1}`).join('\n')
    const data: TurnChangesEntryData = {
      version: 1,
      sessionId: 's-scroll',
      turnId: 't-1',
      cwd: '/work',
      createdAt: 1000,
      files: [{ path: '/work/long.ts', displayPath: 'long.ts', status: 'added', added: 30, removed: 0, sources: ['write'], touchCount: 1 }],
    }

    const bar = renderTurnChangesBar(data, true, plainTheme, {
      config: { ...DEFAULTS, maxInlineDiffRows: 6 },
      loadTurnArchive: () => ({
        version: 1,
        sessionId: 's-scroll',
        turnId: 't-1',
        cwd: '/work',
        createdAt: 1000,
        files: {
          '/work/long.ts': { ...data.files[0]!, diffText: longDiff },
        },
      }),
    })!

    const first = bar.render(80).map((l) => stripTerminalSequences(l))
    expect(first.join('\n')).toContain('line-1')
    expect(first.join('\n')).toContain('1–6/30')
    expect(first.join('\n')).not.toContain('line-10')

    // 滚轮向下滚动 diff 视口
    const diffY = first.findIndex((l) => l.includes('line-1'))
    expect(bar.handleMouse?.(mouseEvent('wheel', diffY, first.length, 80, { wheelDelta: 2 }))?.handled).toBe(true)
    const scrolled = bar.render(80).map((l) => stripTerminalSequences(l))
    expect(scrolled.join('\n')).toContain('7–12/30')
    expect(scrolled.join('\n')).toContain('line-10')

    // 缓存过期返回 undefined 时不报错并给出温和提示
    const expiredBar = renderTurnChangesBar(data, true, plainTheme, {
      config: DEFAULTS,
      loadTurnArchive: () => undefined,
    })!
    expect(stripTerminalSequences(expiredBar.render(80).join('\n'))).toContain('Cached diff expired')
  })

  it('多文件折叠清单保持紧凑无分割线，展开多个文件时在文件间渲染留白与细分割线', () => {
    const data: TurnChangesEntryData = {
      version: 1,
      sessionId: 's-sep',
      turnId: 't-sep',
      cwd: '/work',
      createdAt: 1000,
      files: [
        { path: '/work/.env.development', displayPath: '.env.development', status: 'modified', added: 1, removed: 1, sources: ['edit'], touchCount: 1 },
        { path: '/work/.env.test', displayPath: '.env.test', status: 'modified', added: 1, removed: 1, sources: ['edit'], touchCount: 1 },
      ],
    }

    const bar = renderTurnChangesBar(data, true, plainTheme, {
      config: DEFAULTS,
      loadTurnArchive: () => ({
        version: 1,
        sessionId: 's-sep',
        turnId: 't-sep',
        cwd: '/work',
        createdAt: 1000,
        files: {
          '/work/.env.development': { ...data.files[0]!, diffText: '-1 OLD=1\n+1 NEW=1' },
          '/work/.env.test': { ...data.files[1]!, diffText: '-1 OLD=2\n+1 NEW=2' },
        },
      }),
    })!

    // 全部文件折叠时：紧凑列表，不含横分割线
    const compact = bar.render(80).map((l) => stripTerminalSequences(l))
    expect(compact.some((l) => l.includes('────'))).toBe(false)

    // 依次点开两个文件：文件标题与 diff 之间有留白，且两文件之间有细分割线，点击分割线不误触
    const row1Y = compact.findIndex((l) => l.includes('.env.development') && !l.includes('2 files changed'))
    expect(bar.handleMouse?.(mouseEvent('click', row1Y, compact.length, 80))?.handled).toBe(true)
    const afterOne = bar.render(80).map((l) => stripTerminalSequences(l))
    const row2Y = afterOne.findIndex((l) => l.includes('.env.test') && !l.includes('2 files changed'))
    expect(bar.handleMouse?.(mouseEvent('click', row2Y, afterOne.length, 80))?.handled).toBe(true)

    const bothOpen = bar.render(80)
    expect(bothOpen.every((l) => visibleWidth(l) <= 80)).toBe(true)
    const plain = bothOpen.map((l) => stripTerminalSequences(l))
    const devHeaderIdx = plain.findIndex((l) => l.includes('.env.development') && !l.includes('2 files changed'))
    const dividerIdx = plain.findIndex((l) => l.includes('────'))
    const testHeaderIdx = plain.findIndex((l) => l.includes('.env.test') && !l.includes('2 files changed'))
    expect(devHeaderIdx).toBeGreaterThan(0)
    expect(dividerIdx).toBeGreaterThan(devHeaderIdx + 2)
    expect(testHeaderIdx).toBe(dividerIdx + 1)
    // 文件 1 标题与 diff 之间有空留白，diff 底部与分割线之间有空留白
    expect(plain[devHeaderIdx + 1]!.trim()).toBe('│')
    expect(plain[dividerIdx - 1]!.trim()).toBe('│')
    expect(bar.handleMouse?.(mouseEvent('click', dividerIdx, bothOpen.length, 80))).toBeUndefined()

    // 带真实主题背景色时：文件行、分割线与 diff 区域共享统一中性底色，不出现透明黑条或杂色拼接
    const tintedTheme = {
      ...plainTheme,
      getBgAnsi: (
        token: string,
      ) => (token === 'selectedBg' ? '\x1b[48;2;49;50;68m' : token === 'toolPendingBg' ? '\x1b[48;2;28;35;51m' : '\x1b[48;2;34;34;54m'),
    } as unknown as Theme
    const tintedBar = renderTurnChangesBar(data, true, tintedTheme, {
      config: DEFAULTS,
      loadTurnArchive: () => ({
        version: 1,
        sessionId: 's-sep',
        turnId: 't-sep',
        cwd: '/work',
        createdAt: 1000,
        files: {
          '/work/.env.development': { ...data.files[0]!, diffText: '-1 OLD=1\n+1 NEW=1' },
          '/work/.env.test': { ...data.files[1]!, diffText: '-1 OLD=2\n+1 NEW=2' },
        },
      }),
    })!
    const tCompact = tintedBar.render(80).map((l) => stripTerminalSequences(l))
    const tRow1 = tCompact.findIndex((l) => l.includes('.env.development') && !l.includes('2 files changed'))
    tintedBar.handleMouse?.(mouseEvent('click', tRow1, tCompact.length, 80))
    const tLines = tintedBar.render(80)
    const tPlain = tLines.map((l) => stripTerminalSequences(l))
    const tDevIdx = tPlain.findIndex((l) => l.includes('.env.development') && !l.includes('2 files changed'))
    const tDivIdx = tPlain.findIndex((l) => l.includes('────'))
    const tTestIdx = tPlain.findIndex((l) => l.includes('.env.test') && !l.includes('2 files changed'))
    const drawerBg = '\x1b[48;2;28;35;51m'
    expect(tLines[tDevIdx]!.startsWith(drawerBg)).toBe(true)
    expect(tLines[tDivIdx]!.startsWith(drawerBg)).toBe(true)
    expect(tLines[tTestIdx]!.startsWith(drawerBg)).toBe(true)
  })

  it('extractAcpDiffs 忽略畸形事件并安全提取有效 diff 块', () => {
    expect(extractAcpDiffs(null)).toEqual([])
    expect(extractAcpDiffs({ update: { sessionUpdate: 'agent_message_chunk' } })).toEqual([])
    expect(extractAcpDiffs({
      update: {
        sessionUpdate: 'tool_call_update',
        content: [
          { type: 'content', content: { type: 'text', text: 'ignore' } },
          { type: 'diff', path: '/tmp/x.ts', oldText: 'old', newText: 'new' },
          { type: 'diff', path: '/tmp/y.ts', oldText: null, newText: 'created' },
        ],
      },
    })).toEqual([
      { path: '/tmp/x.ts', oldText: 'old' },
      { path: '/tmp/y.ts', oldText: null },
    ])
  })
})

describe('changes 交互式审阅面板 viewer', () => {
  it('空态、长搜索词、异步 Git 失败与窄屏显示始终不越界，查询失败不显示 clean', async () => {
    const tui = { requestRender() {}, terminal: { rows: 30, columns: 80 } } as unknown as TUI
    const viewer = createChangesViewerComponent(tui, plainTheme, {
      config: DEFAULTS,
      cwd: makeTempDir('pi-changes-empty-'),
      loadTurnChanges: () => [],
      loadSessionChanges: () => [],
      loadGitChanges: async () => ({ inGitRepo: true, items: [], error: 'Git status failed or timed out.' }),
      resetSessionBaseline() {},
    }, () => {})
    const assertFits = () => {
      for (const width of [1, 4, 15, 40, 80]) {
        for (const line of viewer.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }
    assertFits()
    viewer.handleInput('/')
    viewer.handleInput('x'.repeat(70) + '中文')
    expect(stripTerminalSequences(viewer.render(80).join('\n'))).toContain('No files matching')
    assertFits()
    viewer.handleInput('\x1b')
    viewer.handleInput('\t')
    assertFits()
    viewer.handleInput('\t')
    assertFits()
    await vi.waitFor(() => {
      const screen = stripTerminalSequences(viewer.render(80).join('\n'))
      expect(screen).toContain('Git status failed')
      expect(screen).not.toContain('Working tree is clean')
    })
    assertFits()
  })

  it('默认展示 Last turn，支持 Tab 三视角切换、v 键切换单/双栏布局、专注模式与重置二次确认', async () => {
    const requestRender = vi.fn()
    const done = vi.fn()
    const resetBaseline = vi.fn()
    const tui = { requestRender, terminal: { rows: 30, columns: 120 } } as unknown as TUI

    let headAtStart: string | undefined = 'aaa1111'
    let turnItems = [
      {
        path: '/work/src/a.ts',
        displayPath: 'src/a.ts',
        status: 'modified' as const,
        added: 1,
        removed: 1,
        inSession: true,
        sources: ['edit' as const],
        touchCount: 1,
        loadDiff: async () => ({ diffText: '-1 const a = 1\n+1 const a = 2' }),
      },
    ]
    let sessionItems = [
      ...turnItems,
      {
        path: '/work/src/b.ts',
        displayPath: 'src/b.ts',
        status: 'added' as const,
        added: 2,
        removed: 0,
        inSession: true,
        sources: ['write' as const],
        touchCount: 1,
        loadDiff: async () => ({ diffText: '+1 line1\n+2 line2' }),
      },
    ]

    const viewer = createChangesViewerComponent(tui, plainTheme, {
      config: DEFAULTS,
      cwd: '/work',
      getHeadAtStart: () => headAtStart,
      initialHead: 'bbb2222',
      loadTurnChanges: () => turnItems,
      loadSessionChanges: () => sessionItems,
      loadGitChanges: async () => ({
        inGitRepo: true,
        items: [
          {
            path: '/work/src/dirty.ts',
            displayPath: 'src/dirty.ts',
            status: 'modified',
            added: 3,
            removed: 0,
            inSession: false,
            sources: [],
            touchCount: 0,
            loadDiff: async () => ({ diffText: '+1 git-only' }),
          },
        ],
      }),
      resetSessionBaseline: (head) => {
        resetBaseline(head)
        headAtStart = head
        turnItems = []
        sessionItems = []
      },
    }, done)

    // 默认在 Last turn 视角，120 列自动渲染双栏 split diff
    await vi.waitFor(() => {
      const rendered = stripTerminalSequences(viewer.render(120).join('\n'))
      expect(rendered).toContain('const a = 2')
    })

    const wideLines = viewer.render(120)
    expect(wideLines.every((line) => visibleWidth(line) <= 120)).toBe(true)
    const wideText = stripTerminalSequences(wideLines.join('\n'))
    expect(wideText).toContain('[Last turn (1)]')
    expect(wideText).toContain('auto:split')

    // 窄屏 76 列自动回落为 unified
    const narrowLines = viewer.render(76)
    expect(narrowLines.every((line) => visibleWidth(line) <= 76)).toBe(true)
    expect(stripTerminalSequences(narrowLines.join('\n'))).toContain('auto:unified')

    // v 键手动切换布局：auto → split → unified
    viewer.handleInput('v')
    expect(stripTerminalSequences(viewer.render(120).join('\n'))).toContain('Diff layout: split')
    viewer.handleInput('v')
    expect(stripTerminalSequences(viewer.render(120).join('\n'))).toContain('Diff layout: unified')

    // Tab 切到 Session（2 个文件，显示 HEAD moved）
    viewer.handleInput('\t')
    const sessionText = stripTerminalSequences(viewer.render(120).join('\n'))
    expect(sessionText).toContain('[Session (2)]')
    expect(sessionText).toContain('HEAD moved (aaa1111 → bbb2222)')
    expect(sessionText).toContain('src/b.ts')

    // Tab 切到只读 Git
    viewer.handleInput('\t')
    await vi.waitFor(() => {
      expect(stripTerminalSequences(viewer.render(120).join('\n'))).toContain('src/dirty.ts')
    })

    // Tab 切回 Last turn 并测试 R 二次确认重置
    viewer.handleInput('\t')
    viewer.handleInput('R')
    expect(resetBaseline).not.toHaveBeenCalled()
    viewer.handleInput('R')
    expect(resetBaseline).toHaveBeenCalledWith('bbb2222')

    viewer.handleInput('\x1b')
    expect(done).toHaveBeenCalledOnce()
  })

  it('RPC 模式下不追踪改动，也不强行打开 TUI 面板', async () => {
    const workDir = makeTempDir('changes-rpc-work-')
    const rootDir = makeTempDir('changes-rpc-cache-')

    const fileA = join(workDir, 'a.ts')
    writeFileSync(fileA, 'const a = 1\n', 'utf8')
    const listeners = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>()
    const appendedEntries: Array<{ type: string; data: unknown }> = []
    const notifications: string[] = []
    const custom = vi.fn()
    let handler!: (args: string, ctx: ExtensionContext) => Promise<void>

    const ctx = {
      cwd: workDir,
      hasUI: true,
      mode: 'rpc',
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => 'session-rpc' },
      ui: { notify: (msg: string) => notifications.push(msg), custom },
    } as unknown as ExtensionContext
    const pi = {
      on(name: string, fn: (event: unknown, ctx: ExtensionContext) => void) {
        listeners.set(name, [...(listeners.get(name) ?? []), fn])
      },
      appendEntry(type: string, data: unknown) {
        appendedEntries.push({ type, data })
      },
      registerEntryRenderer() {},
      registerCommand(_name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        handler = def.handler
      },
    } as unknown as ExtensionAPI

    registerChangesExtension(pi, DEFAULTS, { storeOptions: { rootDir } })
    const emit = (name: string, payload: unknown = {}) => {
      for (const fn of listeners.get(name) ?? []) fn(payload, ctx)
    }
    emit('session_start', { type: 'session_start', reason: 'startup' })
    emit('agent_start')
    emit('tool_call', { toolCallId: 'c1', toolName: 'edit', input: { path: 'a.ts' } })
    writeFileSync(fileA, 'const a = 2\n', 'utf8')
    emit('tool_execution_end', { toolCallId: 'c1', toolName: 'edit', isError: false })
    emit('agent_end')
    expect(appendedEntries).toHaveLength(0)

    await handler('', ctx)
    expect(custom).not.toHaveBeenCalled()
    expect(notifications.at(-1)).toBe('/changes requires TUI mode')
  })
})
