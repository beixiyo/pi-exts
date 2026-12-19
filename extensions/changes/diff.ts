/**
 * 净改动与 diff 计算引擎（session 基线视角 + 可选纯只读 git 视角）
 *
 * 安全红线：
 * - session 视角完全不接触 git，仅在内存中拿首次修改前基线与当前磁盘实时比对
 * - git 视角严格限制在白名单只读子命令（rev-parse / status / diff --numstat / show），
 *   且强制携带 --no-optional-locks 与 GIT_OPTIONAL_LOCKS=0，绝不写入 .git 或创建 index.lock
 */

import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ChangesConfig } from './config'
import {
  type ActiveTurnFileSnapshot,
  type BaselineReadResult,
  type BaselineSkipReason,
  type ChangeSource,
  type ChangesStore,
  isBinaryBuffer,
  type TrackedFileEntry,
  type TurnArchiveFileInput,
  type TurnArchivePayload,
} from './store'
import { type CompareText, countTextLines, TextDiffCache } from './text-diff'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 5000
const ALLOWED_GIT_SUBCOMMANDS = new Set(['rev-parse', 'status', 'diff', 'show'])

/** 严格只读执行 git 查询命令；强制禁锁且只放行白名单子命令 */
export async function runGitReadOnly(
  args: readonly string[],
  cwd: string,
  options: { maxBuffer?: number; encoding?: 'utf8' | 'buffer' } = {},
): Promise<string | Buffer | undefined> {
  const subcommand = args[0]
  if (!subcommand || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`Refusing non-whitelisted git subcommand: ${String(subcommand)}`)
  }

  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      encoding: options.encoding === 'buffer' ? 'buffer' : 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      windowsHide: true,
    })
    return stdout
  }
  catch {
    return undefined
  }
}

/** 纯只读获取当前 HEAD 短哈希（非 git 目录或尚无提交时返回 undefined） */
export async function readGitHead(cwd: string): Promise<string | undefined> {
  const out = await runGitReadOnly(['rev-parse', '--short', 'HEAD'], cwd)
  if (typeof out !== 'string') return undefined
  const sha = out.trim()
  return sha || undefined
}

/** 纯只读获取 git 仓库根目录 */
export async function readGitRepoRoot(cwd: string): Promise<string | undefined> {
  const out = await runGitReadOnly(['rev-parse', '--show-toplevel'], cwd)
  if (typeof out !== 'string') return undefined
  const root = out.trim()
  return root || undefined
}

/** 计算当前活跃轮次相对本轮开始前基线的净改动列表（用于 agent_end 归档） */
export function computeTurnChanges(
  snapshots: readonly ActiveTurnFileSnapshot[],
  cwd: string,
  config: ChangesConfig,
  cache = new TextDiffCache(),
): TurnArchiveFileInput[] {
  const results: TurnArchiveFileInput[] = []
  const compare = cache.batch(config.contextLines)
  for (const item of snapshots) {
    const baseline: BaselineReadResult = item.baseline.kind === 'file'
      ? { kind: 'file', text: item.baseline.buffer.toString('utf8') }
      : item.baseline.kind === 'missing'
      ? { kind: 'missing' }
      : { kind: 'skipped', reason: item.baseline.skipReason }

    const computed = computeFileChangeFromBaseline(item.path, baseline, item.sources, item.touchCount, cwd, config, compare)
    if (!computed) continue
    results.push({
      path: computed.path,
      displayPath: computed.displayPath,
      status: computed.status,
      added: computed.added,
      removed: computed.removed,
      sources: [...computed.sources],
      touchCount: computed.touchCount,
      ...(computed.diffText !== undefined ? { diffText: computed.diffText } : {}),
      ...(computed.note ? { note: computed.note } : {}),
    })
  }
  return results
}

/** 将归档的轮次快照转换为 ChangeItem 列表（供 /changes 的 Last turn 视角复用） */
export function turnArchiveToChangeItems(archive: TurnArchivePayload | undefined, cwd: string): ChangeItem[] {
  if (!archive) return []
  return Object.values(archive.files).map((record) => ({
    path: record.path,
    displayPath: formatDisplayPath(record.path, cwd),
    status: record.status,
    added: record.added,
    removed: record.removed,
    inSession: true,
    sources: record.sources,
    touchCount: record.touchCount,
    ...(record.note ? { note: record.note } : {}),
    loadDiff: async () => (record.diffText !== undefined ? { diffText: record.diffText } : { note: record.note ?? 'No textual diff' }),
  }))
}

/** 采集本会话相对首次修改前基线的实时净改动清单（完全不碰 git） */
export function collectSessionChanges(
  store: ChangesStore,
  cwd: string,
  config: ChangesConfig,
): ChangeItem[] {
  const manifest = store.getManifest()
  if (!manifest) return []

  const entries = Object.values(manifest.files).sort((a, b) => b.lastTouchedAt - a.lastTouchedAt)
  const items: ChangeItem[] = []
  const compare = store.diffCache.batch(config.contextLines)

  for (const entry of entries) {
    const item = buildSessionChangeItem(store, entry, cwd, config, compare)
    if (item) items.push(item)
  }

  return items
}

/** 采集纯只读 git 工作区改动清单（不修改任何 git 状态或索引锁） */
export async function collectGitChanges(
  cwd: string,
  sessionTrackedPaths: ReadonlySet<string>,
  config: ChangesConfig,
  cache = new TextDiffCache(),
): Promise<GitChangesResult> {
  const repoRoot = await readGitRepoRoot(cwd)
  if (!repoRoot) return { inGitRepo: false, items: [] }

  const rawStatus = await runGitReadOnly(['status', '--porcelain=v1', '-z', '-uall'], repoRoot)
  if (typeof rawStatus !== 'string') {
    return { inGitRepo: true, repoRoot, items: [], error: 'Git status failed or timed out. Press r to retry.' }
  }

  const parsedEntries = parsePorcelainZ(rawStatus)
  if (parsedEntries.length === 0) return { inGitRepo: true, items: [] }

  const numstat = await readGitNumstatMap(repoRoot)
  const canonicalSessionPaths = new Set<string>()
  for (const p of sessionTrackedPaths) {
    canonicalSessionPaths.add(p)
    canonicalSessionPaths.add(canonicalizePath(p))
  }
  const items: ChangeItem[] = []

  for (const entry of parsedEntries) {
    const absPath = resolve(repoRoot, entry.path)
    const displayPath = formatDisplayPath(absPath, cwd)
    const inSession = canonicalSessionPaths.has(absPath) || canonicalSessionPaths.has(canonicalizePath(absPath))
    const stat = numstat.get(entry.path)
    const isUntracked = entry.xy === '??'

    let added = stat?.added ?? 0
    let removed = stat?.removed ?? 0
    let note: string | undefined = stat?.binary ? 'Binary file' : undefined

    // 未跟踪新文件：只读统计行数（受单文件上限保护）
    if (isUntracked) {
      const current = readCurrentDiskFile(absPath, config.maxFileBytes)
      if (current.kind === 'file') {
        added = countTextLines(current.text)
      }
      else if (current.kind === 'skipped') {
        note = formatSkipReason(current.reason, config.maxFileBytes)
      }
    }

    const status = classifyGitStatus(entry.xy)
    const gitBasePath = entry.origPath ?? entry.path

    items.push({
      path: absPath,
      displayPath,
      status,
      added,
      removed,
      inSession,
      sources: [],
      touchCount: 0,
      ...(entry.origPath ? { renamedFrom: formatDisplayPath(resolve(repoRoot, entry.origPath), cwd) } : {}),
      ...(note ? { note } : {}),
      loadDiff: () => computeGitFileDiff(repoRoot, absPath, gitBasePath, status, isUntracked, config, cache.batch(config.contextLines)),
    })
  }

  // 本会话改过的文件排在前面，方便优先审阅
  items.sort((a, b) => Number(b.inSession) - Number(a.inSession) || a.displayPath.localeCompare(b.displayPath))
  return { inGitRepo: true, repoRoot, items }
}

function buildSessionChangeItem(
  store: ChangesStore,
  entry: TrackedFileEntry,
  cwd: string,
  config: ChangesConfig,
  compare: CompareText,
): ChangeItem | undefined {
  const computed = computeFileChangeFromBaseline(
    entry.path,
    store.readBaseline(entry),
    entry.sources,
    entry.touchCount,
    cwd,
    config,
    compare,
  )
  if (!computed) return undefined
  return {
    path: computed.path,
    displayPath: computed.displayPath,
    status: computed.status,
    added: computed.added,
    removed: computed.removed,
    inSession: true,
    sources: computed.sources,
    touchCount: computed.touchCount,
    ...(computed.note ? { note: computed.note } : {}),
    loadDiff: async () => (computed.diffText !== undefined ? { diffText: computed.diffText } : { note: computed.note }),
  }
}

function computeFileChangeFromBaseline(
  absPath: string,
  baseline: BaselineReadResult,
  sources: readonly ChangeSource[],
  touchCount: number,
  cwd: string,
  config: ChangesConfig,
  compare: CompareText,
): ComputedFileChange | undefined {
  const current = readCurrentDiskFile(absPath, config.maxFileBytes)
  const displayPath = formatDisplayPath(absPath, cwd)

  const status: ChangeFileStatus = baseline.kind === 'missing' ? 'added' : current.kind === 'missing' ? 'deleted' : 'modified'
  const file = { path: absPath, displayPath, status, sources, touchCount }
  if (baseline.kind !== 'skipped' && current.kind !== 'skipped') {
    const before = baseline.kind === 'file' ? normalizeLF(baseline.text) : ''
    const after = current.kind === 'file' ? normalizeLF(current.text) : ''
    if (baseline.kind === current.kind && before === after) return undefined
    return { ...file, ...compare(before, after) }
  }

  // 至少一侧为 binary / too-large / unreadable：保留文件项并给出明确提示
  const reason: BaselineSkipReason = current.kind === 'skipped'
    ? current.reason
    : baseline.kind === 'skipped'
    ? baseline.reason
    : 'unreadable'
  const note = formatSkipReason(reason, config.maxFileBytes)

  return { ...file, added: 0, removed: 0, note }
}

async function computeGitFileDiff(
  repoRoot: string,
  absPath: string,
  gitBasePath: string,
  status: ChangeFileStatus,
  isUntracked: boolean,
  config: ChangesConfig,
  compare: CompareText,
): Promise<FileDiffPayload> {
  const current = readCurrentDiskFile(absPath, config.maxFileBytes)
  if (current.kind === 'skipped') {
    return { note: formatSkipReason(current.reason, config.maxFileBytes) }
  }

  if (isUntracked || status === 'added') {
    if (current.kind === 'missing') return { note: 'File no longer exists on disk' }
    return compare('', normalizeLF(current.text))
  }

  // 只读获取 HEAD 原文，不触碰 git index
  const rawHead = await runGitReadOnly(['show', `HEAD:${gitBasePath}`], repoRoot, {
    encoding: 'buffer',
    maxBuffer: config.maxFileBytes + 64 * 1024,
  })
  if (!(rawHead instanceof Buffer)) {
    return { note: 'Unable to read HEAD revision' }
  }

  if (rawHead.length > config.maxFileBytes) {
    return { note: formatSkipReason('too-large', config.maxFileBytes) }
  }
  if (isBinaryBuffer(rawHead)) {
    return { note: formatSkipReason('binary', config.maxFileBytes) }
  }

  const oldNorm = normalizeLF(rawHead.toString('utf8'))
  if (current.kind === 'missing') return compare(oldNorm, '')
  const newNorm = normalizeLF(current.text)
  if (oldNorm === newNorm) return { note: 'Working tree matches HEAD (no textual diff)' }
  return compare(oldNorm, newNorm)
}

async function readGitNumstatMap(repoRoot: string): Promise<Map<string, { added: number; removed: number; binary: boolean }>> {
  const map = new Map<string, { added: number; removed: number; binary: boolean }>()
  const out = await runGitReadOnly(['diff', '--numstat', '-z', 'HEAD'], repoRoot)
  if (typeof out !== 'string' || !out) return map

  const tokens = out.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(token)
    if (!match) continue

    const binary = match[1] === '-' || match[2] === '-'
    const added = binary ? 0 : Number(match[1])
    const removed = binary ? 0 : Number(match[2])
    let path = match[3]!
    // git diff --numstat -z 遇到重命名时，第三段为空字符串，后跟 oldPath\0newPath\0
    if (path === '' && i + 2 < tokens.length) {
      path = tokens[i + 2]!
      i += 2
    }
    if (path) map.set(path, { added, removed, binary })
  }
  return map
}

/** 解析 `git status --porcelain=v1 -z` 的 NUL 分隔记录 */
export function parsePorcelainZ(raw: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = []
  const parts = raw.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const record = parts[i]
    if (!record || record.length < 4) continue
    const xy = record.slice(0, 2)
    const path = record.slice(3)
    const x = xy[0]
    const y = xy[1]
    // 重命名或复制在 -z 模式下紧跟一个 NUL 分隔的原路径
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < parts.length) {
      const origPath = parts[++i]!
      entries.push({ xy, path, origPath })
    }
    else {
      entries.push({ xy, path })
    }
  }
  return entries
}

function classifyGitStatus(xy: string): ChangeFileStatus {
  if (xy === '??') return 'added'
  if (xy.includes('R')) return 'renamed'
  if (xy[0] === 'A' && xy[1] === ' ') return 'added'
  if (xy[0] === 'A' && xy[1] !== 'D') return 'added'
  if (xy[1] === 'D' || xy[0] === 'D') return 'deleted'
  return 'modified'
}

function readCurrentDiskFile(absPath: string, maxFileBytes: number): DiskReadResult {
  let stat
  try {
    stat = lstatSync(absPath)
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'skipped', reason: 'unreadable' }
  }

  if (stat.isSymbolicLink()) {
    try {
      stat = statSync(absPath)
    }
    catch {
      return { kind: 'missing' }
    }
  }

  if (!stat.isFile()) return { kind: 'skipped', reason: 'unreadable' }
  if (stat.size > maxFileBytes) return { kind: 'skipped', reason: 'too-large' }

  try {
    const buffer = readFileSync(absPath)
    if (buffer.length > maxFileBytes) return { kind: 'skipped', reason: 'too-large' }
    if (isBinaryBuffer(buffer)) return { kind: 'skipped', reason: 'binary' }
    return { kind: 'file', text: buffer.toString('utf8') }
  }
  catch {
    return { kind: 'skipped', reason: 'unreadable' }
  }
}

function normalizeLF(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function formatSkipReason(reason: BaselineSkipReason, maxFileBytes: number): string {
  if (reason === 'binary') return 'Binary file — inline diff skipped'
  if (reason === 'too-large') return `File exceeds snapshot limit (${formatBytes(maxFileBytes)})`
  return 'File could not be read'
}

/** 格式化文件体积（B / KB / MB） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 将绝对路径缩写为相对当前会话目录或 ~/ 的友好显示路径（兼容符号链接目录如 macOS /var → /private/var） */
export function formatDisplayPath(absPath: string, cwd: string): string {
  if (cwd) {
    const rel = relative(cwd, absPath)
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) return rel
    const canonRel = relative(canonicalizePath(cwd), canonicalizePath(absPath))
    if (canonRel && !canonRel.startsWith('..') && !canonRel.startsWith('/')) return canonRel
  }
  const home = homedir()
  if (home && absPath.startsWith(`${home}/`)) {
    return `~${absPath.slice(home.length)}`
  }
  return absPath
}

function canonicalizePath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  }
  catch {
    // 路径不存在（如已删除/新建文件）时，向上解析最近存在的祖先目录以消除符号链接差异
    const tail: string[] = []
    let current = resolve(targetPath)
    while (true) {
      const parent = dirname(current)
      if (parent === current) return resolve(targetPath)
      tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''))
      current = parent
      try {
        return join(realpathSync(current), ...tail)
      }
      catch {
        // 继续向上查找
      }
    }
  }
}

export type ChangeFileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export interface FileDiffPayload {
  diffText?: string
  note?: string
}

export interface ChangeItem {
  path: string
  displayPath: string
  status: ChangeFileStatus
  added: number
  removed: number
  /** 该文件是否在当前会话内由 AI 工具改动过 */
  inSession: boolean
  sources: readonly ChangeSource[]
  touchCount: number
  renamedFrom?: string
  note?: string
  loadDiff: () => Promise<FileDiffPayload>
}

export interface GitChangesResult {
  inGitRepo: boolean
  repoRoot?: string
  /** 状态不可用与已确认没有改动必须分开显示 */
  error?: string
  items: ChangeItem[]
}

export interface PorcelainEntry {
  xy: string
  path: string
  origPath?: string
}

type DiskReadResult =
  | { kind: 'file'; text: string }
  | { kind: 'missing' }
  | { kind: 'skipped'; reason: BaselineSkipReason }

interface ComputedFileChange {
  path: string
  displayPath: string
  status: ChangeFileStatus
  added: number
  removed: number
  sources: readonly ChangeSource[]
  touchCount: number
  diffText?: string
  note?: string
}
