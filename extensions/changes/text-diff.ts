import { structuredPatch } from 'diff'
import { createHash } from 'node:crypto'
import { LRUCache } from '../../lib/lru-cache'

// 文件字节数不能限制行比较的代价，尤其是整文件重写。多文件结算还要共用一份预算
const FILE_BUDGET_MS = 20
const BATCH_BUDGET_MS = 60
const MAX_EDIT_LENGTH = 1000
const MAX_INPUT_LINES = 50_000
const MAX_OUTPUT_LINES = 10_000
const SKIPPED = { added: 0, removed: 0, note: 'Diff budget exceeded — inline diff skipped' }

/** 只缓存当前会话内最近的比较结果，不保留旧文件内容 */
export class TextDiffCache {
  private readonly results = new LRUCache<string, TextDiff>(16)

  clear(): void {
    this.results.clear()
  }

  /** 每次轮次结算或 Session 刷新创建一个批次，单文件 Git 预览独立计时 */
  batch(context: number): CompareText {
    let remaining = BATCH_BUDGET_MS
    return (before, after) => {
      const key = createHash('sha256').update(`${context}:${before.length}:`).update(before).update(after).digest('hex')
      const cached = this.results.get(key)
      if (cached) return cached
      if (remaining <= 0) return SKIPPED

      const start = performance.now()
      const budget = Math.min(remaining, FILE_BUDGET_MS)
      const result = compare(before, after, context, budget)
      remaining -= performance.now() - start
      // 不把批次余额不足造成的跳过带到下次独立查询
      if (result !== SKIPPED || budget === FILE_BUDGET_MS) this.results.set(key, result)
      return result
    }
  }
}

/** 按 Pi edit 的显示格式输出上下文、行号及省略标记，避免为格式化再次执行无上限的比较 */
function compare(before: string, after: string, context: number, timeout: number): TextDiff {
  const oldLines = countTextLines(before)
  const newLines = countTextLines(after)
  const longest = Math.max(oldLines, newLines)
  if (longest > MAX_INPUT_LINES) return SKIPPED
  const width = String(Math.max(oldLines + Number(before.endsWith('\n')), newLines + Number(after.endsWith('\n')))).length
  const lineNumber = (value: number) => String(value).padStart(width)

  if (!before || !after) {
    const text = before || after
    if (!text) return { added: 0, removed: 0, note: 'Empty file' }
    if (longest > MAX_OUTPUT_LINES) return { ...SKIPPED, added: newLines, removed: oldLines }
    const prefix = before ? '-' : '+'
    const lines = text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    const diffText = lines.map((line, i) => `${prefix}${lineNumber(i + 1)} ${line}`).join('\n')
    return { added: newLines, removed: oldLines, diffText }
  }

  const patch = structuredPatch('', '', before, after, undefined, undefined, { context, timeout, maxEditLength: MAX_EDIT_LENGTH })
  if (!patch) return SKIPPED

  const output: string[] = []
  const gap = ` ${' '.repeat(width)} ...`
  let added = 0
  let removed = 0
  let oldLine = 1
  for (const hunk of patch.hunks) {
    if (output.length + hunk.lines.length > MAX_OUTPUT_LINES) return SKIPPED
    if (hunk.oldStart > oldLine) output.push(gap)
    oldLine = hunk.oldStart
    let newLine = hunk.newStart
    for (const line of hunk.lines) {
      const prefix = line[0]
      if (prefix === '\\') continue // unified patch 的 EOF 标记不是源码行
      output.push(`${prefix}${lineNumber(prefix === '+' ? newLine : oldLine)} ${line.slice(1)}`)
      if (prefix === '+') added++
      else oldLine++
      if (prefix === '-') removed++
      else newLine++
    }
  }
  if (oldLine <= oldLines) output.push(gap)
  return { added, removed, diffText: output.join('\n') }
}

/** 统计文本行数，不为超多短行的输入分配与行数相等的数组 */
export function countTextLines(text: string): number {
  let lines = text && !text.endsWith('\n') ? 1 : 0
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++
  return lines
}

export type CompareText = (before: string, after: string) => TextDiff

type TextDiff = { added: number; removed: number } & ({ diffText: string } | { note: string })
