import { initTheme, type Theme } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { renderAdaptiveDiffLines, resolveEffectiveDiffLayout } from './split'

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
} as Theme

describe('自适应双栏 / 单栏 diff 渲染', () => {
  it('按宽度与布局策略自动切换 split 与 unified', () => {
    expect(resolveEffectiveDiffLayout('auto', 120, 110)).toBe('split')
    expect(resolveEffectiveDiffLayout('auto', 100, 110)).toBe('unified')
    expect(resolveEffectiveDiffLayout('unified', 160, 110)).toBe('unified')
    expect(resolveEffectiveDiffLayout('split', 80, 110)).toBe('split')
    expect(resolveEffectiveDiffLayout('split', 36, 110)).toBe('unified')
  })

  it('宽屏渲染左右双栏并排对齐，精确更新右栏上下文行号且绝不溢出宽度', () => {
    initTheme('dark')
    const diff = [
      ' 1 const a = 1',
      '-2 const oldName = "hello"',
      '+2 const newName = "hello"',
      '+3 const extra = true',
      ' 3 return newName',
    ].join('\n')

    const wide = renderAdaptiveDiffLines(diff, 'src/demo.ts', plainTheme, 120, { layout: 'auto', splitMinWidth: 110 })
    expect(wide.layout).toBe('split')
    expect(wide.lines.every((line) => visibleWidth(line) === 120)).toBe(true)

    const plain = wide.lines.map((line) => stripTerminalSequences(line))
    // 第 1 行上下文左右两栏都有
    expect(plain[0]).toContain(' 1 const a = 1')
    expect(plain[0]).toContain('│')
    // 第 2 行修改左右并排
    expect(plain[1]).toContain('-2 const oldName = "hello"')
    expect(plain[1]).toContain('+2 const newName = "hello"')
    // 第 3 行纯新增：左栏为空槽，右栏为 +3
    const [left3, right3] = plain[2]!.split('│')
    expect(left3!.trim()).toBe('')
    expect(right3).toContain('+3 const extra = true')
    // 第 4 行上下文：左栏旧行号 3，右栏受 +1 偏移自动显示新行号 4
    const [left4, right4] = plain[3]!.split('│')
    expect(left4).toContain(' 3 return newName')
    expect(right4).toContain(' 4 return newName')
  })

  it('窄屏自动回退为单栏 unified，且长行折行与纯删除/省略行均严格不越界', () => {
    const diff = [
      '-1 ' + 'a'.repeat(90),
      '+1 ' + 'b'.repeat(90),
      '   ...',
      '-9 removedOnly',
    ].join('\n')

    const narrow = renderAdaptiveDiffLines(diff, 'src/long.ts', plainTheme, 72, { layout: 'auto', splitMinWidth: 110 })
    expect(narrow.layout).toBe('unified')
    expect(narrow.lines.every((line) => visibleWidth(line) <= 72)).toBe(true)

    const splitWrapped = renderAdaptiveDiffLines(diff, 'src/long.ts', plainTheme, 110, { layout: 'split', splitMinWidth: 110 })
    expect(splitWrapped.layout).toBe('split')
    expect(splitWrapped.lines.every((line) => visibleWidth(line) <= 110)).toBe(true)
    // 原本 3 个逻辑行（配对修改 + 省略行 + 纯删除），90 字符长行在 54 列半栏内自动折成 2 行，共 4 行
    expect(splitWrapped.lines).toHaveLength(4)
    expect(stripTerminalSequences(splitWrapped.lines[1]!)).toContain('aaaa')
    expect(stripTerminalSequences(splitWrapped.lines[1]!)).toContain('bbbb')
    const lastPlain = stripTerminalSequences(splitWrapped.lines.at(-1)!)
    const [leftLast, rightLast] = lastPlain.split('│')
    expect(leftLast).toContain('-9 removedOnly')
    expect(rightLast!.trim()).toBe('')
  })
})
