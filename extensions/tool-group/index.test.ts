import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'
import {
  AssistantMessageComponent,
  type CodemodeToolDetails,
  createEditToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
  type SessionEntry,
  type Theme,
  type ToolDefinition,
  ToolExecutionComponent,
  type ToolRenderers,
} from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences, Text, type TUI, type TuiMouseEvent, visibleWidth } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticIcon, toolIcon, uiIcon } from '../../lib/tool-icons'
import diffHighlight from '../diff-highlight'
import toolIcons from '../tool-icons'
import { DEFAULTS, loadConfig, type ToolGroupConfig } from './config'
import { deriveToolGroups } from './grouping'
import { registerToolGroupExtension } from './index'

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as Theme

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!()
  }
  vi.unstubAllEnvs()
})

describe('loadConfig', () => {
  it('返回完整默认值，并安全归一化合法覆盖与非法值', () => {
    expect(loadConfig({})).toEqual(DEFAULTS)

    const custom = loadConfig({
      enabled: false,
      defaultCollapsed: false,
      runningBehavior: 'expand-group',
      minGroupSize: 3,
      soloFoldTools: ['codemode', 'bash', 'codemode', ' '],
      alwaysVisibleTools: ['ask_user', 'edit'],
      keepErrorsVisible: false,
      foldThinking: false,
      thinkingRunningBehavior: 'collapse',
      absorbThinking: false,
      showThinkingCount: false,
      showThinkingPreview: false,
      expandNativeOnMemberOpen: true,
      showIcons: false,
      showDuration: false,
      showCodemodeChildren: false,
      maxSummaryItems: 8,
      maxCodemodeSummaryItems: 2,
      paddingY: 0,
      colors: {
        headerBg: 'toolPendingBg',
        errorHeaderBg: 'transparent',
        listBg: '#222236',
        thinkingBg: '#1c2333',
      },
      commandName: '/tg',
    })
    expect(custom).toEqual({
      enabled: false,
      defaultCollapsed: false,
      runningBehavior: 'expand-group',
      minGroupSize: 3,
      soloFoldTools: ['codemode', 'bash'],
      alwaysVisibleTools: ['ask_user', 'edit'],
      keepErrorsVisible: false,
      foldThinking: false,
      thinkingRunningBehavior: 'collapse',
      absorbThinking: false,
      showThinkingCount: false,
      showThinkingPreview: false,
      expandNativeOnMemberOpen: true,
      showIcons: false,
      showDuration: false,
      showCodemodeChildren: false,
      maxSummaryItems: 8,
      maxCodemodeSummaryItems: 2,
      paddingY: 0,
      colors: {
        headerBg: { kind: 'token', token: 'toolPendingBg' },
        errorHeaderBg: { kind: 'transparent' },
        listBg: { kind: 'color', color: expect.any(Object) },
        thinkingBg: { kind: 'color', color: expect.any(Object) },
      },
      commandName: 'tg',
    })

    const invalid = loadConfig({
      runningBehavior: 'unknown',
      thinkingRunningBehavior: 'invalid',
      minGroupSize: 0,
      maxSummaryItems: 99,
      maxCodemodeSummaryItems: -1,
      paddingY: 9,
      colors: { headerBg: 'not-a-color' },
      commandName: 'bad cmd',
      soloFoldTools: 'not-array',
    })
    expect(invalid.runningBehavior).toBe('show-running')
    expect(invalid.thinkingRunningBehavior).toBe('show')
    expect(invalid.minGroupSize).toBe(1)
    expect(invalid.maxSummaryItems).toBe(5)
    expect(invalid.maxCodemodeSummaryItems).toBe(4)
    expect(invalid.paddingY).toBe(1)
    expect(invalid.colors.headerBg).toEqual({ kind: 'token', token: 'selectedBg' })
    expect(invalid.colors.thinkingBg).toEqual({ kind: 'token', token: 'toolPendingBg' })
    expect(invalid.commandName).toBe('tool-group')
    expect(invalid.soloFoldTools).toEqual(['codemode'])

    expect(loadConfig({ commandName: false }).commandName).toBe(false)
  })
})

describe('deriveToolGroups', () => {
  it('连续工具与 edit/codemode 合并为一组，中间插入 assistant 正文文字自动新开区域', () => {
    const entries: SessionEntry[] = [
      userEntry('u1', '帮我排查并修复'),
      assistantEntry('a1', [
        { type: 'thinking', thinking: '先读文件' },
        toolCallBlock('c1', 'read', { path: 'src/a.ts' }),
      ]),
      toolResultEntry('r1', 'c1', 'read', 'line1\nline2', false),
      assistantEntry('a2', [
        toolCallBlock('c2', 'codemode', { code: 'await tools.read({ path: "src/b.ts" })' }),
      ]),
      toolResultEntry('r2', 'c2', 'codemode', 'ok', false, {
        calls: [
          { id: 'c2/1', name: 'read', args: '{"path":"src/b.ts"}', status: 'ok', durationMs: 20 },
          { id: 'c2/2', name: 'bash', args: '{"command":"pnpm test"}', status: 'ok', durationMs: 300 },
        ],
      } satisfies CodemodeToolDetails),
      // 中间插入正文回答：切开前一组，且本条自带的工具开启新区域
      assistantEntry('a3', [
        { type: 'text', text: '找到根因了，下面开始修改并验证。' },
        toolCallBlock('c3', 'edit', { path: 'src/a.ts' }),
      ]),
      toolResultEntry('r3', 'c3', 'edit', 'Updated', false, { diff: '- 1 old\n+ 1 new' }),
      assistantEntry('a4', [
        toolCallBlock('c4', 'bash', { command: 'pnpm run test' }),
      ]),
      toolResultEntry('r4', 'c4', 'bash', 'all pass', false),
      assistantEntry('a5', [
        { type: 'text', text: '已全部修复并通过。' },
      ]),
    ]

    const derived = deriveToolGroups({ entries, config: DEFAULTS })
    expect(derived.groups).toHaveLength(2)
    expect(derived.groups[0]!.members.map((m) => m.id)).toEqual(['c1', 'c2'])
    expect(derived.groups[0]!.members[1]!.codemodeCalls).toHaveLength(2)
    expect(derived.groups[1]!.members.map((m) => m.id)).toEqual(['c3', 'c4'])
    expect(derived.callToGroup.get('c1')?.isHead).toBe(true)
    expect(derived.callToGroup.get('c2')?.isHead).toBe(false)
    expect(derived.callToGroup.get('c3')?.isHead).toBe(true)
  })

  it('默认单条工具也紧凑折叠成组，minGroupSize=2 时仅单条 codemode 成组；alwaysVisibleTools 始终豁免并切开分组', () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [toolCallBlock('c1', 'read', { path: 'a.ts' })]),
      toolResultEntry('r1', 'c1', 'read', 'ok', false),
      assistantEntry('a2', [{ type: 'text', text: '继续用 codemode 批量查一下' }]),
      assistantEntry('a3', [toolCallBlock('c2', 'codemode', { code: 'return 1' })]),
      toolResultEntry('r2', 'c2', 'codemode', '1', false, {
        calls: [{ id: 'c2/1', name: 'read', args: '{}', status: 'ok' }],
      }),
      assistantEntry('a4', [toolCallBlock('c3', 'ask_user', { questions: [] })]),
      toolResultEntry('r3', 'c3', 'ask_user', 'yes', false),
      assistantEntry('a5', [toolCallBlock('c4', 'read', { path: 'b.ts' }), toolCallBlock('c5', 'write', { path: 'c.ts' })]),
      toolResultEntry('r4', 'c4', 'read', 'ok', false),
      toolResultEntry('r5', 'c5', 'write', 'ok', false),
    ]

    // 默认 minGroupSize=1：c1 单条普通工具也成组，ask_user 豁免并切开分组
    const derived = deriveToolGroups({ entries, config: DEFAULTS })
    expect(derived.callToGroup.has('c1')).toBe(true)
    expect(derived.callToGroup.has('c3')).toBe(false)
    expect(derived.groups.map((g) => g.members.map((m) => m.id))).toEqual([['c1'], ['c2'], ['c4', 'c5']])

    // minGroupSize=2 时单条普通工具不成组，但 soloFoldTools 里的 codemode 仍单独折叠
    const min2 = deriveToolGroups({ entries, config: { ...DEFAULTS, minGroupSize: 2 } })
    expect(min2.callToGroup.has('c1')).toBe(false)
    expect(min2.callToGroup.has('c2')).toBe(true)
    expect(min2.callToGroup.has('c3')).toBe(false)
  })

  it('并行工具耗时按区间并集计算，不重复叠加', () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [
        toolCallBlock('c1', 'read', { path: 'a.ts' }),
        toolCallBlock('c2', 'read', { path: 'b.ts' }),
      ]),
    ]
    const liveCalls = new Map([
      ['c1', { id: 'c1', toolName: 'read', args: {}, running: false, settled: true, isError: false, startedAt: 1000, endedAt: 2000 }],
      ['c2', { id: 'c2', toolName: 'read', args: {}, running: false, settled: true, isError: false, startedAt: 1200, endedAt: 2500 }],
    ])
    const derived = deriveToolGroups({ entries, config: DEFAULTS, liveCalls })
    expect(derived.groups[0]!.durationMs).toBe(1500)
  })
})

describe('三层交互、运行态切换、兼容 tool-icons 与 diff-highlight', () => {
  it('默认三层点击展开与收起，第 3 层完整保留 tool-icons 与 diff-highlight，窄屏不溢出', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/dev/null')
    initTheme('dark')

    const entries: SessionEntry[] = [
      assistantEntry('a1', [
        toolCallBlock('c1', 'bash', { command: 'pnpm run test' }),
        toolCallBlock('c2', 'edit', { path: 'src/app.ts', edits: [{ oldText: 'old', newText: 'new' }] }),
        toolCallBlock('c3', 'codemode', { code: 'await tools.read({ path: "a.ts" })' }),
      ]),
      toolResultEntry('r1', 'c1', 'bash', '42 passed', false, undefined, 1200),
      toolResultEntry('r2', 'c2', 'edit', 'Updated', false, { diff: '- 1 old\n+ 1 new', firstChangedLine: 1 }, 50),
      toolResultEntry('r3', 'c3', 'codemode', 'done', false, {
        calls: [
          { id: 'c3/1', name: 'read', args: '{"path":"a.ts"}', status: 'ok', durationMs: 10 },
          { id: 'c3/2', name: 'read', args: '{"path":"b.ts"}', status: 'ok', durationMs: 15 },
          { id: 'c3/3', name: 'bash', args: '{"command":"git status"}', status: 'ok', durationMs: 40 },
        ],
      } satisfies CodemodeToolDetails, 600),
    ]

    const harness = mountHarness(entries, DEFAULTS)

    // 真实叠加 tool-icons + diff-highlight 包装后的 edit 工具定义，确认与 tool-group 零冲突
    const editDef = resolveWithIconsAndDiff('edit', createEditToolDefinition(process.cwd()) as unknown as ToolRenderers)
    const bashDef: ToolDefinition = {
      name: 'bash',
      label: 'bash',
      description: '',
      parameters: {} as never,
      execute: vi.fn(),
      renderCall: (args, theme) => new Text(theme.bold(`$ ${String((args as { command?: string }).command ?? '')}`), 0, 0),
      renderResult: (_result, options, theme) =>
        new Text(theme.fg('toolOutput', options.expanded ? '42 passed\nFULL OUTPUT LINE' : '42 passed'), 0, 0),
    }
    const codemodeDef: ToolDefinition = {
      name: 'codemode',
      label: 'codemode',
      description: '',
      parameters: {} as never,
      execute: vi.fn(),
      renderCall: () => new Text('codemode native script', 0, 0),
      renderResult: () => new Text('codemode native result', 0, 0),
    }

    const comp1 = createToolComponent('bash', 'c1', { command: 'pnpm run test' }, bashDef, harness.tui)
    comp1.setExpanded(false)
    comp1.updateResult({ content: [{ type: 'text', text: '42 passed' }], isError: false, durationMs: 1200 }, false)

    const comp2 = createToolComponent('edit', 'c2', { path: 'src/app.ts', edits: [{ oldText: 'old', newText: 'new' }] }, editDef, harness.tui)
    comp2.setExpanded(false)
    comp2.updateResult({
      content: [{ type: 'text', text: 'Updated' }],
      details: { diff: '- 1 old\n+ 1 new', firstChangedLine: 1 },
      isError: false,
      durationMs: 50,
    }, false)

    const comp3 = createToolComponent('codemode', 'c3', { code: 'await tools.read({ path: "a.ts" })' }, codemodeDef, harness.tui)
    comp3.setExpanded(false)
    comp3.updateResult({
      content: [{ type: 'text', text: 'done' }],
      details: {
        calls: [
          { id: 'c3/1', name: 'read', args: '{}', status: 'ok' },
          { id: 'c3/2', name: 'read', args: '{}', status: 'ok' },
          { id: 'c3/3', name: 'bash', args: '{}', status: 'ok' },
        ],
      },
      isError: false,
      durationMs: 600,
    }, false)

    // 第 1 层：折叠态 —— head 输出 1 空行 + 带上下 padding 的 3 行汇总条，非 head 返回 0 行
    const collapsed = comp1.render(100)
    expect(collapsed).toHaveLength(4)
    expect(collapsed[0]).toBe('')
    expect(stripTerminalSequences(collapsed[1]!).trim()).toBe('▎')
    expect(stripTerminalSequences(collapsed[3]!).trim()).toBe('▎')
    const headerPlain = stripTerminalSequences(collapsed[2]!)
    const readGlyph = toolIcon('read')!.glyph
    const bashGlyph = toolIcon('bash')!.glyph
    expect(headerPlain).toContain(uiIcon('fold_closed')!.glyph)
    expect(headerPlain).toContain('3 calls')
    expect(headerPlain).toContain(`${bashGlyph} bash×1`)
    expect(headerPlain).toContain(`${uiIcon('rename')!.glyph} edit×1`)
    expect(headerPlain).toContain(`codemode×1 (${readGlyph} read×2 · ${bashGlyph} bash×1)`)
    expect(headerPlain).toContain('1.9s')
    expect(comp2.render(100)).toEqual([])
    expect(comp3.render(100)).toEqual([])

    // 窄屏安全截断
    const narrow = comp1.render(34)
    expect(narrow.every((line) => visibleWidth(line) <= 34)).toBe(true)

    // press 不吞拖拽，右键不触发，空行不触发
    expect(comp1.handleMouse(mouseEvent('press', 2, 4, 100))).toBeUndefined()
    expect(comp1.handleMouse(mouseEvent('click', 0, 4, 100))).toBeUndefined()
    expect(comp1.handleMouse(mouseEvent('click', 2, 4, 100, 'right'))).toBeUndefined()

    // 点击汇总条（含上下 padding 行，此处点 y=1 顶部留白行）→ 进入第 2 层清单视图（1 空行 + 3 汇总 + 3 清单行 + 1 底部留白 = 8 行）
    expect(comp1.handleMouse(mouseEvent('click', 1, 4, 100))?.handled).toBe(true)
    const listLines = comp1.render(100)
    expect(listLines).toHaveLength(8)
    const listPlain = listLines.map((line) => stripTerminalSequences(line))
    expect(listPlain[2]).toContain(uiIcon('fold_open')!.glyph)
    expect(listPlain[4]).toContain('pnpm run test')
    expect(listPlain[4]).toContain(toolIcon('bash', undefined, 'pnpm')!.glyph)
    expect(listPlain[5]).toContain('src/app.ts')
    expect(listPlain[5]).toContain('+1 -1')
    expect(listPlain[5]).toContain(toolIcon('edit', 'src/app.ts')!.glyph)
    expect(listPlain[6]).toContain('codemode')
    expect(listPlain[6]).toContain(`${readGlyph} read×2 · ${bashGlyph} bash×1`)
    expect(listPlain[7]!.trim()).toBe('│')

    // 点击第 5 行（edit 清单行）→ 展开第 3 层：原样渲染带 tool-icons + diff-highlight 的 edit 卡片
    expect(comp1.handleMouse(mouseEvent('click', 5, listLines.length, 100))?.handled).toBe(true)
    const withEditOpen = comp1.render(100)
    expect(withEditOpen.length).toBeGreaterThan(8)
    const editJoined = stripTerminalSequences(withEditOpen.join('\n'))
    expect(editJoined).toContain(`${toolIcon('edit', 'src/app.ts')!.glyph} edit src/app.ts`)
    expect(editJoined).toContain('+ 1 new')
    expect(editJoined).toContain('- 1 old')

    // 点击第 4 行（bash 清单行）→ 展开 bash 原生卡片，再点击 bash 原生卡片内部仅切换其原生输出，不误折组
    expect(comp1.handleMouse(mouseEvent('click', 4, withEditOpen.length, 100))?.handled).toBe(true)
    const withBashOpen = comp1.render(100)
    const bashCardY = withBashOpen.findIndex((line) => stripTerminalSequences(line).includes('$ pnpm run test'))
    expect(bashCardY).toBeGreaterThan(4)
    expect(stripTerminalSequences(withBashOpen.join('\n'))).not.toContain('FULL OUTPUT LINE')

    expect(comp1.handleMouse(mouseEvent('click', bashCardY, withBashOpen.length, 100))?.handled).toBe(true)
    const afterInnerClick = comp1.render(100)
    expect(stripTerminalSequences(afterInnerClick.join('\n'))).toContain('FULL OUTPUT LINE')
    // 组本身依然保持展开，edit 也依然打开着
    expect(stripTerminalSequences(afterInnerClick[2]!)).toContain(uiIcon('fold_open')!.glyph)

    // 再点汇总行（y=2）→ 一次性折回第 1 层
    expect(comp1.handleMouse(mouseEvent('click', 2, afterInnerClick.length, 100))?.handled).toBe(true)
    expect(comp1.render(100)).toHaveLength(4)
  })

  it('运行中仅自动展开最后一个运行的工具且保持原生高度，工具间隙不闪动，出现正文或回合结束自动折起', () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [
        toolCallBlock('c1', 'read', { path: 'src/a.ts' }),
        toolCallBlock('c2', 'bash', { command: 'pnpm build' }),
      ]),
    ]
    let now = 1000
    const harness = mountHarness(entries, DEFAULTS, () => now)

    const def: ToolDefinition = {
      name: 'mock',
      label: 'mock',
      description: '',
      parameters: {} as never,
      execute: vi.fn(),
      renderCall: (args) => {
        const rec = args as { path?: string; command?: string }
        return new Text(`NATIVE:${rec.command ?? rec.path ?? ''}`, 0, 0)
      },
      renderResult: (result, opts) =>
        new Text(`OUT:${opts.expanded ? 'FULL:' : 'CAP:'}${(result.content[0] as { text?: string })?.text ?? ''}`, 0, 0),
    }

    const comp1 = createToolComponent('read', 'c1', { path: 'src/a.ts' }, def, harness.tui)
    const comp2 = createToolComponent('bash', 'c2', { command: 'pnpm build' }, def, harness.tui)
    comp1.setExpanded(false)
    comp2.setExpanded(false)

    // c1 与 c2 并行运行：只自动展开最后一个正在运行的 c2（不叠两张卡片），且维持原生预览高度上限
    harness.emit('tool_execution_start', { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'src/a.ts' } })
    comp1.markExecutionStarted()
    comp1.updateResult({ content: [{ type: 'text', text: 'reading...' }], isError: false }, true)
    harness.emit('tool_execution_start', { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'bash', args: { command: 'pnpm build' } })
    comp2.markExecutionStarted()
    comp2.updateResult({ content: [{ type: 'text', text: 'building...' }], isError: false }, true)

    const parallelJoined = stripTerminalSequences(comp1.render(100).join('\n'))
    expect(parallelJoined).toContain('2 calls (2 running)')
    expect(parallelJoined).toContain('NATIVE:pnpm build')
    expect(parallelJoined).toContain('OUT:CAP:building...')
    expect(parallelJoined).not.toContain('NATIVE:src/a.ts')
    expect(comp2.render(100)).toEqual([])

    // c1 结束，c2 仍在运行：继续展示 c2
    now = 1200
    harness.emit('tool_execution_end', {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'file body' }] },
      isError: false,
      durationMs: 200,
    })
    comp1.updateResult({ content: [{ type: 'text', text: 'file body' }], isError: false, durationMs: 200 }, false)

    const whileRunning = stripTerminalSequences(comp1.render(100).join('\n'))
    expect(whileRunning).toContain('2 calls (1 running)')
    expect(whileRunning).toContain('NATIVE:pnpm build')
    expect(whileRunning).not.toContain('NATIVE:src/a.ts')

    // c2 刚结束但 agent 回合仍在继续（等待下一工具或正文）：保留最后一个工具 c2 展开，避免界面反复闪动
    now = 2500
    harness.emit('tool_execution_end', {
      type: 'tool_execution_end',
      toolCallId: 'c2',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'built' }] },
      isError: false,
      durationMs: 1300,
    })
    comp2.updateResult({ content: [{ type: 'text', text: 'built' }], isError: false, durationMs: 1300 }, false)

    const betweenTools = stripTerminalSequences(comp1.render(100).join('\n'))
    expect(betweenTools).toContain('2 calls')
    expect(betweenTools).not.toContain('running')
    expect(betweenTools).toContain('NATIVE:pnpm build')
    expect(betweenTools).toContain('OUT:CAP:built')

    // 助手开始输出正文（新区域边界）：前一组立即自动折回汇总条
    harness.emit('message_start', {
      type: 'message_start',
      message: assistantMessage([{ type: 'text', text: '构建已完成。' }]),
    })
    const afterProse = comp1.render(100)
    expect(afterProse).toHaveLength(4)
    expect(stripTerminalSequences(afterProse[2]!)).toContain('2 calls')
    expect(stripTerminalSequences(afterProse[2]!)).not.toContain('running')
  })

  it('单条工具与 codemode：运行中直接显示原生卡片，跑完自动折为 1 行具体摘要，点击一步展开原生详情且带全宽背景色', () => {
    const bgTheme = {
      fg: (color: string, text: string) => color === 'accent' ? `\x1b[34m${text}\x1b[39m` : text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      italic: (text: string) => text,
      getBgAnsi: (token: string) => token === 'selectedBg' ? '\x1b[48;2;49;50;68m' : token === 'customMessageBg' ? '\x1b[48;2;34;34;54m' : '\x1b[48;2;51;32;42m',
    } as unknown as Theme

    const entries: SessionEntry[] = [
      assistantEntry('a1', [toolCallBlock('cm1', 'codemode', { code: 'await tools.read({ path: "a.ts" })' })]),
    ]
    const harness = mountHarness(entries, DEFAULTS, undefined, bgTheme)
    const def: ToolDefinition = {
      name: 'codemode',
      label: 'codemode',
      description: '',
      parameters: {} as never,
      execute: vi.fn(),
      renderCall: () => new Text('CODEMODE_SCRIPT', 0, 0),
      renderResult: () => new Text('CODEMODE_RESULT', 0, 0),
    }

    const comp = createToolComponent('codemode', 'cm1', { code: 'await tools.read({ path: "a.ts" })' }, def, harness.tui)
    comp.setExpanded(false)
    harness.emit('tool_execution_start', {
      type: 'tool_execution_start',
      toolCallId: 'cm1',
      toolName: 'codemode',
      args: { code: 'await tools.read({ path: "a.ts" })' },
    })
    comp.markExecutionStarted()

    // 单条运行中直接显示原生内容，不额外多画一行冗余 "1 call (1 running)" 头部
    const runningLines = comp.render(80)
    expect(stripTerminalSequences(runningLines.join('\n'))).toContain('CODEMODE_SCRIPT')
    expect(stripTerminalSequences(runningLines.join('\n'))).not.toContain('1 call')

    // 跑完后自动折成 1 行带全宽背景色的紧凑摘要，不写 "1 call · codemode×1"
    harness.emit('tool_execution_end', {
      type: 'tool_execution_end',
      toolCallId: 'cm1',
      toolName: 'codemode',
      result: {
        content: [{ type: 'text', text: 'ok' }],
        details: { calls: [{ id: 'cm1/1', name: 'read', args: '{}', status: 'ok' }] },
      },
      isError: false,
      durationMs: 420,
    })
    comp.updateResult({
      content: [{ type: 'text', text: 'ok' }],
      details: { calls: [{ id: 'cm1/1', name: 'read', args: '{}', status: 'ok' }] },
      isError: false,
      durationMs: 420,
    }, false)
    // 回合未结束前保持原生卡片不闪动，agent_end 后自动折成紧凑汇总条
    expect(stripTerminalSequences(comp.render(80).join('\n'))).toContain('CODEMODE_RESULT')
    harness.emit('agent_end', { type: 'agent_end' })

    const settled = comp.render(80)
    expect(settled).toHaveLength(4)
    expect(settled[1]).toContain('\x1b[48;2;49;50;68m')
    expect(settled[1]).toContain('\x1b[34m▎\x1b[39m')
    expect(settled[2]).toContain('\x1b[48;2;49;50;68m')
    expect(settled[2]).toContain('\x1b[34m▎\x1b[39m')
    expect(settled[2]!.endsWith('\x1b[49m')).toBe(true)
    expect(visibleWidth(settled[2]!)).toBe(80)
    expect(settled[3]).toContain('\x1b[34m▎\x1b[39m')
    const settledPlain = stripTerminalSequences(settled[2]!)
    expect(settledPlain).toContain('▎  ✓')
    expect(settledPlain).toContain('codemode')
    expect(settledPlain).toContain(`${toolIcon('read')!.glyph} read×1`)
    expect(settledPlain).not.toContain('1 call')

    // 单击一步直接展开原生完整卡片，再点顶部标题收起
    expect(comp.handleMouse(mouseEvent('click', 2, settled.length, 80))?.handled).toBe(true)
    const opened = comp.render(80)
    expect(stripTerminalSequences(opened.join('\n'))).toContain('CODEMODE_SCRIPT')
    expect(stripTerminalSequences(opened.join('\n'))).toContain('CODEMODE_RESULT')

    expect(comp.handleMouse(mouseEvent('click', 2, opened.length, 80))?.handled).toBe(true)
    expect(comp.render(80)).toHaveLength(4)
  })

  it('runningBehavior=expand-group 时运行中自动展开第 2 层清单，跑完自动折起（不被初始 setExpanded(false) 覆写）', () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [
        toolCallBlock('c1', 'read', { path: 'a.ts' }),
        toolCallBlock('c2', 'read', { path: 'b.ts' }),
      ]),
    ]
    const harness = mountHarness(entries, { ...DEFAULTS, runningBehavior: 'expand-group' })

    const comp1 = createToolComponent('read', 'c1', { path: 'a.ts' }, undefined, harness.tui)
    const comp2 = createToolComponent('read', 'c2', { path: 'b.ts' }, undefined, harness.tui)
    // 模拟 Pi 在创建每个组件后立刻执行 component.setExpanded(false)
    comp1.setExpanded(false)
    comp2.setExpanded(false)

    harness.emit('tool_execution_start', { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a.ts' } })
    harness.emit('tool_execution_start', { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'read', args: { path: 'b.ts' } })

    // 运行中自动展开为清单（1 空行 + 3 汇总 + 2 清单行 + 1 底部留白 = 7 行）
    const runningLines = comp1.render(90)
    expect(runningLines).toHaveLength(7)
    expect(stripTerminalSequences(runningLines[2]!)).toContain(uiIcon('fold_open')!.glyph)

    // 全部结束且回合收束后自动折叠为带 padding 的汇总条（1 空行 + 3 汇总 = 4 行）
    harness.emit('tool_execution_end', { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', result: { content: [] }, isError: false })
    harness.emit('tool_execution_end', { type: 'tool_execution_end', toolCallId: 'c2', toolName: 'read', result: { content: [] }, isError: false })
    expect(comp1.render(90)).toHaveLength(7)
    harness.emit('agent_end', { type: 'agent_end' })
    expect(comp1.render(90)).toHaveLength(4)
  })

  it('失败项在折叠态露出一行摘要，点击一步打开第 2 层与该条完整报错', () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [
        toolCallBlock('c1', 'read', { path: 'ok.ts' }),
        toolCallBlock('c2', 'bash', { command: 'pnpm test' }),
      ]),
      toolResultEntry('r1', 'c1', 'read', 'ok', false),
      toolResultEntry('r2', 'c2', 'bash', 'AssertionError: expected 1 to be 2\nstack...', true),
    ]
    const harness = mountHarness(entries, DEFAULTS)

    const errDef: ToolDefinition = {
      name: 'bash',
      label: 'bash',
      description: '',
      parameters: {} as never,
      execute: vi.fn(),
      renderCall: () => new Text('$ pnpm test', 0, 0),
      renderResult: () => new Text('FULL_STACK_TRACE', 0, 0),
    }
    const comp1 = createToolComponent('read', 'c1', { path: 'ok.ts' }, undefined, harness.tui)
    const comp2 = createToolComponent('bash', 'c2', { command: 'pnpm test' }, errDef, harness.tui)
    comp1.setExpanded(false)
    comp2.setExpanded(false)
    comp2.updateResult({ content: [{ type: 'text', text: 'AssertionError: expected 1 to be 2\nstack...' }], isError: true }, false)

    // 折叠态：空行 + 顶部留白 + 汇总行（1 failed）+ 1 行失败摘要 + 底部留白 = 5 行
    const collapsed = comp1.render(100)
    expect(collapsed).toHaveLength(5)
    expect(stripTerminalSequences(collapsed[2]!)).toContain('1 failed')
    expect(stripTerminalSequences(collapsed[3]!)).toContain('AssertionError: expected 1 to be 2')

    // 点击失败摘要行（y=3）→ 一步展开组并打开 c2 的第 3 层原生错误
    expect(comp1.handleMouse(mouseEvent('click', 3, collapsed.length, 100))?.handled).toBe(true)
    const expanded = comp1.render(100)
    expect(stripTerminalSequences(expanded.join('\n'))).toContain('FULL_STACK_TRACE')
  })

  it('Ctrl+O (setExpanded) 与 /tool-group 命令联动，且吸收纯工具步骤的隐藏 Thinking 占位行', async () => {
    initTheme('dark')
    const msg1 = assistantMessage([
      { type: 'thinking', thinking: '先看看两个文件' },
      toolCallBlock('c1', 'read', { path: 'a.ts' }),
      toolCallBlock('c2', 'read', { path: 'b.ts' }),
    ])
    const msgWithText = assistantMessage([
      { type: 'thinking', thinking: '总结一下' },
      { type: 'text', text: '这是正文回答' },
    ])
    const entries: SessionEntry[] = [
      { type: 'message', id: 'a1', parentId: null, timestamp: '', message: msg1 },
      toolResultEntry('r1', 'c1', 'read', 'A_BODY', false),
      toolResultEntry('r2', 'c2', 'read', 'B_BODY', false),
      { type: 'message', id: 'a2', parentId: 'r2', timestamp: '', message: msgWithText },
    ]
    const harness = mountHarness(entries, DEFAULTS)

    const comp1 = createToolComponent('read', 'c1', { path: 'a.ts' }, undefined, harness.tui)
    const comp2 = createToolComponent('read', 'c2', { path: 'b.ts' }, undefined, harness.tui)
    comp1.setExpanded(false)
    comp2.setExpanded(false)
    comp1.updateResult({ content: [{ type: 'text', text: 'A_BODY' }], isError: false }, false)
    comp2.updateResult({ content: [{ type: 'text', text: 'B_BODY' }], isError: false }, false)

    // 纯工具步骤里的思考已被合并进工具组：无论 hideThinkingBlock 是 true 还是 false，都不在组外重复铺开
    const groupedThinkingComp = new AssistantMessageComponent(msg1, false)
    expect(groupedThinkingComp.render(80)).toEqual([])
    groupedThinkingComp.setHideThinkingBlock(true)
    expect(groupedThinkingComp.render(80)).toEqual([])

    // 工具组汇总行显示思考计数，展开第 2 层按时间顺序看到思考行，点思考行展开第 3 层思考全文
    const summaryPlain = stripTerminalSequences(comp1.render(100)[2]!)
    expect(summaryPlain).toContain('1 thought')
    expect(summaryPlain).toContain(diagnosticIcon('hint').glyph)

    // 点击汇总行进入第 2 层：空行 + 3 汇总 + 1 条思考 + 2 条工具 + 1 底部留白 = 8 行
    expect(comp1.handleMouse(mouseEvent('click', 2, 4, 100))?.handled).toBe(true)
    const level2 = comp1.render(100)
    expect(level2).toHaveLength(8)
    expect(stripTerminalSequences(level2[4]!)).toContain('先看看两个文件')

    // 点击第 4 行思考条目展开第 3 层思考正文，再直接点正文区域也能收起
    expect(comp1.handleMouse(mouseEvent('click', 4, level2.length, 100))?.handled).toBe(true)
    const level3 = comp1.render(100)
    expect(level3.length).toBeGreaterThan(8)
    const inGroupBodyY = level3.findIndex((line, idx) => idx > 4 && stripTerminalSequences(line).includes('先看看两个文件'))
    expect(inGroupBodyY).toBeGreaterThan(4)
    expect(comp1.handleMouse(mouseEvent('press', inGroupBodyY, level3.length, 100))).toBeUndefined()
    expect(comp1.handleMouse(mouseEvent('click', inGroupBodyY, level3.length, 100))?.handled).toBe(true)
    expect(comp1.render(100)).toHaveLength(8)

    // 带正文的独立消息：思考折叠为 1 行，正文保留
    const textComp = new AssistantMessageComponent(msgWithText, false)
    const textLines = textComp.render(80)
    const textPlain = stripTerminalSequences(textLines.join('\n'))
    expect(textPlain).toContain('thought')
    expect(textPlain).toContain('总结一下')
    expect(textPlain).toContain('这是正文回答')

    // Ctrl+O 全部展开 → 组展开到第 3 层，两个成员的原生内容都可见
    comp1.setExpanded(true)
    comp2.setExpanded(true)
    const allOpen = stripTerminalSequences(comp1.render(90).join('\n'))
    expect(allOpen).toContain('A_BODY')
    expect(allOpen).toContain('B_BODY')

    // Ctrl+O 全部收起 → 折回带 padding 的汇总条
    comp1.setExpanded(false)
    comp2.setExpanded(false)
    expect(comp1.render(90)).toHaveLength(4)

    // /tool-group expand / collapse / thinking / status 命令
    const cmd = harness.commands.get('tool-group')!
    expect(cmd.getArgumentCompletions?.('t')?.map((item) => item.value)).toEqual(['toggle', 'thinking'])

    await cmd.handler('expand', harness.ctx as never)
    expect(comp1.render(90)).toHaveLength(8)

    await cmd.handler('thinking expand', harness.ctx as never)
    expect(stripTerminalSequences(textComp.render(80).join('\n'))).toContain(uiIcon('fold_open')!.glyph)

    await cmd.handler('collapse', harness.ctx as never)
    expect(comp1.render(90)).toHaveLength(4)
    expect(stripTerminalSequences(textComp.render(80).join('\n'))).toContain(uiIcon('fold_closed')!.glyph)

    await cmd.handler('status', harness.ctx as never)
    expect(harness.notifications.at(-1)).toContain('1 group(s)')
    expect(harness.notifications.at(-1)).toContain('1 grouped thought(s)')

    // 卸载后完全恢复 Pi 原生渲染（包括非 head 成员恢复显示）
    harness.detach()
    expect(comp2.render(90).length).toBeGreaterThan(0)
  })

  it('独立思考过程：流式思考中实时显示，正文一出现自动折为 1 行，可点击原地展开/收起并与 Ctrl+T 联动', () => {
    initTheme('dark')
    const thinkingTheme = {
      ...plainTheme,
      getBgAnsi: (token: string) =>
        token === 'toolPendingBg'
          ? '\x1b[48;2;28;35;51m'
          : token === 'customMessageBg'
          ? '\x1b[48;2;34;34;54m'
          : '\x1b[48;2;38;38;64m',
    } as unknown as Theme
    const harness = mountHarness([], DEFAULTS, undefined, thinkingTheme)

    // 阶段 1：正在流式吐思考，后面还没有正文 -> 实时展示思考正文
    const streamingOnlyThinking = assistantMessage([
      { type: 'thinking', thinking: '第一行思考\n第二行关键推断' },
    ])
    const comp = new AssistantMessageComponent(undefined, false)
    comp.updateContent(streamingOnlyThinking, true)

    const streamingLines = comp.render(80)
    const streamingPlain = stripTerminalSequences(streamingLines.join('\n'))
    expect(streamingPlain).toContain('thinking')
    expect(streamingPlain).toContain('第二行关键推断')

    // 阶段 2：思考完毕、正文开始流式输出 -> 思考自动折成 1 行，正文原样显示
    const streamingWithText = assistantMessage([
      { type: 'thinking', thinking: '第一行思考\n第二行关键推断' },
      { type: 'text', text: '这里是正式回答内容。' },
    ])
    comp.updateContent(streamingWithText, true)

    const foldedLines = comp.render(80)
    const foldedPlain = foldedLines.map((line) => stripTerminalSequences(line))
    const toggleY = foldedPlain.findIndex((line) => line.includes('thought'))
    expect(toggleY).toBeGreaterThanOrEqual(0)
    expect(foldedLines[toggleY]).toContain('\x1b[48;2;28;35;51m')
    expect(foldedLines[toggleY]).not.toContain('\x1b[48;2;34;34;54m')
    expect(foldedPlain[toggleY]).toContain(uiIcon('fold_closed')!.glyph)
    expect(foldedPlain[toggleY]).toContain('第一行思考')
    expect(foldedPlain[toggleY]).toContain('(2 lines)')
    expect(foldedPlain.join('\n')).not.toContain('第二行关键推断')
    expect(foldedPlain.join('\n')).toContain('这里是正式回答内容。')

    // 左键点击思考标题行 -> 原地展开完整思考正文，正文依然完整
    expect(comp.handleMouse(mouseEvent('click', toggleY, foldedLines.length, 80))?.handled).toBe(true)
    const openedLines = comp.render(80)
    const openedPlain = stripTerminalSequences(openedLines.join('\n'))
    expect(openedPlain).toContain(uiIcon('fold_open')!.glyph)
    expect(openedPlain).toContain('第二行关键推断')
    expect(openedPlain).toContain('这里是正式回答内容。')

    // 直接点击展开后的思考正文行也能收起（press 仍透传选字，不误触发）
    const thinkingBodyY = openedLines.findIndex((line) => stripTerminalSequences(line).includes('第二行关键推断'))
    expect(thinkingBodyY).toBeGreaterThan(toggleY)
    expect(comp.handleMouse(mouseEvent('press', thinkingBodyY, openedLines.length, 80))).toBeUndefined()
    expect(comp.handleMouse(mouseEvent('click', thinkingBodyY, openedLines.length, 80))?.handled).toBe(true)
    expect(stripTerminalSequences(comp.render(80).join('\n'))).not.toContain('第二行关键推断')

    // Ctrl+T (setHideThinkingBlock) 联动展开与收起
    comp.setHideThinkingBlock(true)
    expect(stripTerminalSequences(comp.render(80).join('\n'))).not.toContain('第二行关键推断')
    comp.setHideThinkingBlock(false)
    expect(stripTerminalSequences(comp.render(80).join('\n'))).toContain('第二行关键推断')

    // 卸载后恢复原生行为
    harness.detach()
  })

  it('正文与思考交错输出时，thought 块上方与前文保持 1 行空行间距（与下方对称且不重复）', () => {
    initTheme('dark')
    mountHarness([], DEFAULTS)

    const interleaved = assistantMessage([
      { type: 'thinking', thinking: '第一段思考' },
      { type: 'text', text: '第一段回答' },
      { type: 'thinking', thinking: '第二段思考\n第二段详情' },
      { type: 'text', text: '第二段回答' },
    ])
    const comp = new AssistantMessageComponent(interleaved, false)
    const plain = comp.render(80).map((line) => stripTerminalSequences(line))

    const text1Y = plain.findIndex((line) => line.includes('第一段回答'))
    const thought2Y = plain.findIndex((line) => line.includes('第二段思考'))
    const text2Y = plain.findIndex((line) => line.includes('第二段回答'))

    // thought 块自带上下 1 行 padding（▎），其上方与 text1 之间、下方与 text2 之间均应各有 1 个纯空行
    expect(plain[0]).toBe('')
    expect(plain[text1Y + 1]).toBe('')
    expect(plain[text1Y + 2]!.trim()).toBe('▎')
    expect(thought2Y).toBe(text1Y + 3)
    expect(plain[thought2Y + 1]!.trim()).toBe('▎')
    expect(plain[thought2Y + 2]).toBe('')
    expect(text2Y).toBe(thought2Y + 3)

    // 点击补出的空行不误触展开；点击第二段 thought 正常展开
    expect(comp.handleMouse(mouseEvent('click', text1Y + 1, plain.length, 80))).toBeUndefined()
    expect(comp.handleMouse(mouseEvent('click', thought2Y, plain.length, 80))?.handled).toBe(true)
    expect(stripTerminalSequences(comp.render(80).join('\n'))).toContain('第二段详情')
  })

  it('foldThinking=false 时保持原生思考正文，仅在 hideThinkingBlock=true 时吸收隐藏占位行', () => {
    initTheme('dark')
    const msg1 = assistantMessage([
      { type: 'thinking', thinking: '原始思考正文' },
      toolCallBlock('c1', 'read', { path: 'a.ts' }),
      toolCallBlock('c2', 'read', { path: 'b.ts' }),
    ])
    const entries: SessionEntry[] = [
      { type: 'message', id: 'a1', parentId: null, timestamp: '', message: msg1 },
      toolResultEntry('r1', 'c1', 'read', 'ok', false),
      toolResultEntry('r2', 'c2', 'read', 'ok', false),
    ]
    mountHarness(entries, { ...DEFAULTS, foldThinking: false })

    const comp = new AssistantMessageComponent(msg1, true)
    expect(comp.render(80)).toEqual([])
    comp.setHideThinkingBlock(false)
    expect(stripTerminalSequences(comp.render(80).join('\n'))).toContain('原始思考正文')
  })

  it('历史残缺无 toolResult 的工具不误判为 running，且 /reload 多次挂载不叠层', () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [
        toolCallBlock('c1', 'read', { path: 'a.ts' }),
        toolCallBlock('c2', 'read', { path: 'b.ts' }),
      ]),
    ]
    // 连续挂载两次模拟 /reload，只有最后一次挂载的 controller 生效
    const first = mountHarness(entries, { ...DEFAULTS, minGroupSize: 10 })
    const second = mountHarness(entries, DEFAULTS)

    const comp1 = createToolComponent('read', 'c1', { path: 'a.ts' }, undefined, second.tui)
    const comp2 = createToolComponent('read', 'c2', { path: 'b.ts' }, undefined, second.tui)
    comp1.setExpanded(false)
    comp2.setExpanded(false)

    // 没有 toolResult 且不在运行态：按已完成折叠为带 padding 汇总条，不卡在 running
    const lines = comp1.render(90)
    expect(lines).toHaveLength(4)
    expect(stripTerminalSequences(lines[2]!)).not.toContain('running')
    expect(comp2.render(90)).toEqual([])

    // 卸载旧实例不应影响新实例
    first.detach()
    expect(comp1.render(90)).toHaveLength(4)

    // paddingY=0 时恢复 1 行紧凑模式
    const compact = mountHarness(entries, { ...DEFAULTS, paddingY: 0 })
    const compactComp = createToolComponent('read', 'c1', { path: 'a.ts' }, undefined, compact.tui)
    compactComp.setExpanded(false)
    expect(compactComp.render(90)).toHaveLength(2)
  })

  it('全局 toolOutputExpanded=true 遗留、运行中点卡片或收起后再开时，新建 codemode 仍自动折叠并保持原生预览高度上限', async () => {
    const entries: SessionEntry[] = [
      assistantEntry('a1', [toolCallBlock('cm1', 'codemode', { code: 'const x = 1' })]),
    ]
    let globalExpanded = true
    const setToolsExpanded = vi.fn((next: boolean) => { globalExpanded = next })
    const harness = mountHarness(entries, DEFAULTS, undefined, plainTheme, {
      getToolsExpanded: () => globalExpanded,
      setToolsExpanded,
    })
    // session_start 时已把残留的全局 toolOutputExpanded 同步复位为 false
    expect(setToolsExpanded).toHaveBeenCalledWith(false)
    expect(globalExpanded).toBe(false)

    const def: ToolDefinition = {
      name: 'codemode',
      label: 'codemode',
      description: '',
      parameters: {} as never,
      execute: vi.fn(),
      renderCall: (_args, _theme, ctx) => new Text(ctx.expanded ? 'CODE_FULL' : 'CODE_PREVIEW', 0, 0),
      renderResult: (_result, opts) => new Text(opts.expanded ? 'OUTPUT_FULL_10000_CHARS' : 'OUTPUT_PREVIEW_5_LINES', 0, 0),
    }

    // 场景 1：即便 Pi 在新建组件时因遗留态调用 setExpanded(true)，也不直接撑开无上限输出或跳过自动折叠
    const comp = createToolComponent('codemode', 'cm1', { code: 'const x = 1' }, def, harness.tui)
    comp.setExpanded(true)
    harness.emit('tool_execution_start', { type: 'tool_execution_start', toolCallId: 'cm1', toolName: 'codemode', args: { code: 'const x = 1' } })
    comp.markExecutionStarted()
    comp.updateResult({ content: [{ type: 'text', text: 'partial' }], details: { calls: [] }, isError: false }, true)

    const whileRunning = stripTerminalSequences(comp.render(90).join('\n'))
    expect(whileRunning).toContain('CODE_PREVIEW')
    expect(whileRunning).toContain('OUTPUT_PREVIEW_5_LINES')
    expect(whileRunning).not.toContain('OUTPUT_FULL_10000_CHARS')

    // 场景 2：运行中点击单条 codemode 卡片展开原生全量后，跑完依然自动折成 3 行汇总条，且复位原生高度上限
    const runningHeight = comp.render(90).length
    comp.handleMouse(mouseEvent('click', 2, runningHeight, 90))
    expect(stripTerminalSequences(comp.render(90).join('\n'))).toContain('OUTPUT_FULL_10000_CHARS')

    harness.emit('tool_execution_end', {
      type: 'tool_execution_end',
      toolCallId: 'cm1',
      toolName: 'codemode',
      result: {
        content: [{ type: 'text', text: 'done' }],
        details: { calls: [{ id: 'cm1/1', name: 'read', args: '{}', status: 'ok' }] },
      },
      isError: false,
      durationMs: 122,
    })
    comp.updateResult({
      content: [{ type: 'text', text: 'done' }],
      details: { calls: [{ id: 'cm1/1', name: 'read', args: '{}', status: 'ok' }] },
      isError: false,
      durationMs: 122,
    }, false)

    // 工具刚结束但回合尚未结束：保持卡片不闪动，同时已复位为原生高度上限预览
    const betweenTurn = stripTerminalSequences(comp.render(90).join('\n'))
    expect(betweenTurn).toContain('OUTPUT_PREVIEW_5_LINES')
    expect(betweenTurn).not.toContain('OUTPUT_FULL_10000_CHARS')

    // 回合结束自动收起为 1 空行 + 3 行汇总条，绝不把全量结果倾倒在底部
    harness.emit('agent_end', { type: 'agent_end' })
    const folded = comp.render(90)
    expect(folded).toHaveLength(4)
    expect(stripTerminalSequences(folded[2]!)).toContain(' ✓')

    // 场景 3：手动点开折叠条时，原生卡片仍处于有高度上限的预览态；再点卡片内部才展开全量；收起后再开回到预览态
    expect(comp.handleMouse(mouseEvent('click', 2, folded.length, 90))?.handled).toBe(true)
    const openedPreview = comp.render(90)
    expect(stripTerminalSequences(openedPreview.join('\n'))).toContain('OUTPUT_PREVIEW_5_LINES')
    expect(stripTerminalSequences(openedPreview.join('\n'))).not.toContain('OUTPUT_FULL_10000_CHARS')

    const bodyY = openedPreview.findIndex((line) => stripTerminalSequences(line).includes('OUTPUT_PREVIEW_5_LINES'))
    expect(comp.handleMouse(mouseEvent('click', bodyY, openedPreview.length, 90))?.handled).toBe(true)
    expect(stripTerminalSequences(comp.render(90).join('\n'))).toContain('OUTPUT_FULL_10000_CHARS')

    // 点顶部汇总条收起，再重新点开 → 恢复有上限的预览态
    expect(comp.handleMouse(mouseEvent('click', 2, comp.render(90).length, 90))?.handled).toBe(true)
    expect(comp.render(90)).toHaveLength(4)
    expect(comp.handleMouse(mouseEvent('click', 2, 4, 90))?.handled).toBe(true)
    expect(stripTerminalSequences(comp.render(90).join('\n'))).toContain('OUTPUT_PREVIEW_5_LINES')
    expect(stripTerminalSequences(comp.render(90).join('\n'))).not.toContain('OUTPUT_FULL_10000_CHARS')

    // 场景 4：/tool-group collapse 同步复位全局 toolOutputExpanded
    globalExpanded = true
    setToolsExpanded.mockClear()
    await harness.commands.get('tool-group')!.handler('collapse', harness.ctx as never)
    expect(setToolsExpanded).toHaveBeenCalledWith(false)
    expect(comp.render(90)).toHaveLength(4)
  })

  it('RPC 模式下跳过分组状态跟踪，并在命令中提示仅支持 TUI', async () => {
    const setToolsExpanded = vi.fn()
    const harness = mountHarness([], DEFAULTS, undefined, plainTheme, {
      getToolsExpanded: () => true,
      setToolsExpanded,
    }, 'rpc')

    expect(setToolsExpanded).not.toHaveBeenCalled()
    await harness.commands.get('tool-group')!.handler('status', harness.ctx as never)
    expect(harness.notifications.at(-1)).toBe('/tool-group requires TUI mode')
  })
})

function mountHarness(
  entries: SessionEntry[],
  config: ToolGroupConfig,
  now?: () => number,
  themeOverride: Theme = plainTheme,
  uiExtras: Partial<ExtensionContext['ui']> = {},
  mode: ExtensionContext['mode'] = 'tui',
) {
  const listeners = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => void>>()
  const commands = new Map<string, {
    handler: (args: string, ctx: ExtensionContext) => Promise<void>
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null
  }>()
  const notifications: string[] = []
  const requestRender = vi.fn()
  const tui = { requestRender } as unknown as TUI

  const ctx = {
    cwd: process.cwd(),
    mode,
    sessionManager: {
      buildContextEntries: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getCwd: () => process.cwd(),
    },
    ui: {
      theme: themeOverride,
      notify(message: string) {
        notifications.push(message)
      },
      ...uiExtras,
    },
  } as unknown as ExtensionContext

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => void) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    registerCommand(name: string, options: {
      handler: (args: string, ctx: ExtensionContext) => Promise<void>
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null
    }) {
      commands.set(name, options)
    },
  } as unknown as ExtensionAPI

  const mounted = registerToolGroupExtension(pi, config, { fallbackTheme: themeOverride, now })
  cleanups.push(mounted.detach)

  const emit = (eventName: string, payload: unknown) => {
    for (const handler of listeners.get(eventName) ?? []) {
      handler(payload, ctx)
    }
  }
  emit('session_start', { type: 'session_start', reason: 'startup' })

  return { ...mounted, emit, ctx, tui, commands, notifications, requestRender }
}

function createToolComponent(
  name: string,
  id: string,
  args: unknown,
  definition: ToolRenderers | ToolDefinition | undefined,
  tui: TUI,
) {
  return new ToolExecutionComponent(name, id, args, { showImages: false, outputPad: 1 }, definition, tui, process.cwd())
}

function resolveWithIconsAndDiff(name: string, base: ToolRenderers): ToolRenderers {
  const resolvers: Array<(toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = []
  const pi = {
    registerToolRenderer(resolver: (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) {
      resolvers.push(resolver)
    },
    registerMarkdownTransformer: vi.fn(),
  } as unknown as ExtensionAPI
  diffHighlight(pi)
  toolIcons(pi)

  const run = (index: number): ToolRenderers | undefined =>
    index < resolvers.length ? resolvers[index]!(name, () => run(index + 1)) : base
  return run(0) ?? base
}

function mouseEvent(
  type: TuiMouseEvent['type'],
  y: number,
  height: number,
  width: number,
  button: TuiMouseEvent['button'] = 'left',
): TuiMouseEvent {
  return {
    type,
    button,
    x: 2,
    y,
    screenX: 2,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

function toolCallBlock(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args }
}

function assistantMessage(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'test-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 0,
  }
}

function assistantEntry(id: string, content: AssistantMessage['content']): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '',
    message: assistantMessage(content),
  }
}

function userEntry(id: string, text: string): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '',
    message: { role: 'user', content: text, timestamp: 0 },
  }
}

function toolResultEntry(
  id: string,
  toolCallId: string,
  toolName: string,
  text: string,
  isError: boolean,
  details?: unknown,
  durationMs?: number,
): SessionEntry {
  const message = {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    details,
    isError,
    timestamp: 0,
    ...(durationMs !== undefined ? { durationMs } : {}),
  } as ToolResultMessage
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '',
    message,
  }
}
