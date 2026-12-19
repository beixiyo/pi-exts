/**
 * 按轮次 + 会话级文件基线磁盘存储与 LRU 生命周期管理
 *
 * - 独立存放在 ~/.pi/agent/changes/<sessionKey>/（blobs/ 存会话首次基线，turns/ 存每轮归档净 diff），
 *   绝不往 session JSONL 写大段内容，绝不触碰项目目录与 .git
 * - 轮次隔离：每轮 agent_start 重置本轮基线，agent_end 仅归档本轮产生的净改动，互不串联
 * - 复用 lib/lru-cache（canEvict 保护当前活跃会话、onEvict 同步删目录、prune 统一执行 TTL/条数/总字节淘汰）
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import { LRUCache } from '../../lib/lru-cache'
import { getAgentDir } from '../../lib/settings'
import type { ChangesConfig } from './config'
import { TextDiffCache } from './text-diff'

const MANIFEST_VERSION = 1
const TURN_ARCHIVE_VERSION = 1
const BINARY_PROBE_BYTES = 8192
const ORPHAN_GRACE_MS = 60_000
const MS_PER_DAY = 24 * 60 * 60 * 1000

/** 检测字节序列是否包含 NUL 字节（作为二进制文件启发式判据） */
export function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true
  }
  return false
}

/** 将 sessionId 映射为安全且唯一的目录名，杜绝路径穿越 */
export function toSessionDirKey(sessionId: string): string {
  const safePrefix = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'session'
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
  return `${safePrefix}-${digest}`
}

/** Pi 的 resolveToCwd 未公开导出；只对原生工具的路径应用这些输入规则，不改写 ACP 的文件名 */
function resolveToolPath(raw: string, cwd: string): string | undefined {
  const normalized = raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ').replace(/^@/, '')
  if (normalized.startsWith('file://')) {
    try {
      return fileURLToPath(normalized)
    }
    catch {
      return undefined
    }
  }
  if (normalized === '~') return homedir()
  if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    return join(homedir(), normalized.slice(2))
  }
  if (process.platform === 'win32' && !normalized.includes('\\')) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(normalized)
    if (drive) return resolve(`${drive[1]!.toUpperCase()}:/`, drive[2] ?? '')
  }
  return resolve(cwd, normalized)
}

function hashFilePath(absPath: string): string {
  return createHash('sha256').update(absPath).digest('hex').slice(0, 24)
}

function isSafePathSegment(segment: string): boolean {
  return Boolean(segment) && !segment.includes('/') && !segment.includes('\\') && segment !== '.' && segment !== '..'
}

/** 管理每轮改动采集、会话基线持久化与全局缓存目录的 LRU 裁剪 */
export class ChangesStore {
  /** 与会话基线共用生命周期，轮次归档、面板和状态查询可复用相同内容的比较 */
  readonly diffCache = new TextDiffCache()

  private readonly rootDir: string
  private readonly config: ChangesConfig
  private readonly now: () => number

  private activeSessionId?: string
  private activeDirKey?: string
  private activeCwd: string = process.cwd()
  private manifest?: SessionManifest
  private persistedOnDisk = false
  private activeMarker?: string

  /** 预捕获队列：按 toolCallId 保存尚未落盘确认的基线快照（同时服务 session 级与 turn 级） */
  private readonly pendingCalls = new Map<string, PendingCallCapture>()

  /** 当前活跃轮次（agent_start → agent_end）的内存追踪态 */
  private readonly turnBaselines = new Map<string, BaselineSnapshot>()
  private readonly turnTouched = new Map<string, ActiveTurnTouch>()

  /** 全局缓存目录的 LRU 索引：迭代顺序严格保持最旧 → 最新 */
  private readonly sessions: LRUCache<string, SessionIndexMeta>
  private totalBytes = 0

  constructor(config: ChangesConfig, options: ChangesStoreOptions = {}) {
    this.config = config
    this.rootDir = options.rootDir ?? join(getAgentDir(), 'changes')
    this.now = options.now ?? (() => Date.now())

    this.sessions = new LRUCache<string, SessionIndexMeta>({
      maxSize: config.maxSessions,
      autoEvict: false,
      // 非本实例的活跃缓存也受保护；超限时宁可推迟淘汰
      canEvict: ({ key }) => key !== this.activeDirKey && this.evictInactive(key),
      onEvict: ({ value }) => {
        this.totalBytes = Math.max(0, this.totalBytes - value.totalBytes)
      },
    })
  }

  /** 当前缓存根目录路径 */
  getRootDir(): string {
    return this.rootDir
  }

  /** 获取当前活跃会话清单（只读视图） */
  getManifest(): SessionManifest | undefined {
    return this.manifest
  }

  /** 获取当前会话已追踪的文件绝对路径集合 */
  getTrackedPaths(): Set<string> {
    if (!this.manifest) return new Set()
    return new Set(Object.keys(this.manifest.files))
  }

  /** 切换或恢复当前会话，并自动对历史缓存执行一次 LRU + TTL 裁剪 */
  activateSession(sessionId: string, cwd: string, headAtStart?: string): PruneReport {
    const dirKey = toSessionDirKey(sessionId)
    this.releaseMarker()
    this.diffCache.clear()
    this.manifest = undefined
    this.activeSessionId = sessionId
    this.activeDirKey = dirKey
    this.activeCwd = cwd
    this.pendingCalls.clear()
    this.beginTurn()

    if (existsSync(join(this.rootDir, dirKey))) this.markActive(dirKey)
    const existing = this.readManifestFromDisk(dirKey)
    if (existing && existing.sessionId === sessionId) {
      this.manifest = existing
      this.persistedOnDisk = true
      if (!existing.headAtStart && headAtStart) {
        existing.headAtStart = headAtStart
      }
      existing.updatedAt = this.now()
      this.writeManifestAtomic(dirKey, existing)
    }
    else {
      const ts = this.now()
      this.manifest = {
        version: MANIFEST_VERSION,
        sessionId,
        cwd,
        createdAt: ts,
        updatedAt: ts,
        ...(headAtStart ? { headAtStart } : {}),
        files: {},
      }
      this.persistedOnDisk = false
    }

    return this.prune()
  }

  /** 开启新一轮对话追踪（仅清空本轮内存基线，不影响已归档轮次与会话首次基线） */
  beginTurn(): void {
    this.turnBaselines.clear()
    this.turnTouched.clear()
  }

  /** 为尚未记录初始 HEAD 的当前会话补记只读 HEAD（不触发空会话落盘） */
  setHeadAtStart(sessionId: string, head: string | undefined): void {
    if (!head || !this.manifest || this.manifest.sessionId !== sessionId) return
    if (!this.manifest.headAtStart) {
      this.manifest.headAtStart = head
    }
  }

  /**
   * 工具落盘前预捕获目标文件的修改前基线（仅读盘一次，绝不修改任何磁盘或 git 状态）
   * - 会话级：同一路径仅保留整会话首次基线
   * - 轮次级：同一路径仅保留本轮首次基线，使各轮改动彼此独立
   */
  prepareCapture(toolCallId: string, rawPath: string, source: ChangeSource): void {
    if (!this.manifest || !rawPath.trim()) return
    const absPath = resolveToolPath(rawPath, this.activeCwd)
    if (!absPath) return

    const needsSessionBaseline = !this.manifest.files[absPath]
    const needsTurnBaseline = !this.turnBaselines.has(absPath)

    if (!needsSessionBaseline && !needsTurnBaseline) {
      this.pendingCalls.set(toolCallId, { path: absPath, source })
      return
    }

    // 同轮并行写入同一文件时复用最早预捕获的快照，避免竞态把后半段内容当成基线
    let sharedSnapshot: BaselineSnapshot | undefined
    for (const pending of this.pendingCalls.values()) {
      if (pending.path === absPath && (pending.turnSnapshot ?? pending.sessionSnapshot)) {
        sharedSnapshot = pending.turnSnapshot ?? pending.sessionSnapshot
        break
      }
    }

    const captured = sharedSnapshot ?? this.captureFileSnapshot(absPath)
    if (!captured) return

    this.pendingCalls.set(toolCallId, {
      path: absPath,
      source,
      ...(needsSessionBaseline ? { sessionSnapshot: captured } : {}),
      ...(needsTurnBaseline ? { turnSnapshot: captured } : {}),
    })
  }

  /** 工具结束时提交或丢弃预捕获基线；仅成功执行才记录 */
  commitCapture(toolCallId: string, ok: boolean): boolean {
    const pending = this.pendingCalls.get(toolCallId)
    if (!pending) return false
    this.pendingCalls.delete(toolCallId)
    if (!ok || !this.manifest || !this.activeDirKey) return false

    this.recordTurnTouch(pending.path, pending.source, pending.turnSnapshot)
    return this.recordCommittedEntry(pending.path, pending.source, pending.sessionSnapshot)
  }

  /** 记录 ACP 后端上报的 diff 更新（会话级与轮次级各自保留首次 oldText） */
  recordAcpDiff(rawPath: string, oldText: string | null | undefined): boolean {
    if (!this.manifest || !this.activeDirKey || !rawPath.trim()) return false
    const absPath = resolve(this.activeCwd, rawPath)

    const snapshot = this.snapshotFromOldText(oldText)
    this.recordTurnTouch(absPath, 'acp', this.turnBaselines.has(absPath) ? undefined : snapshot)
    return this.recordCommittedEntry(absPath, 'acp', this.manifest.files[absPath] ? undefined : snapshot)
  }

  /** 取出本轮已成功修改过的文件基线快照（供 agent_end 结算本轮净改动） */
  takeActiveTurnSnapshots(): ActiveTurnFileSnapshot[] {
    const out: ActiveTurnFileSnapshot[] = []
    for (const [absPath, touch] of this.turnTouched) {
      const snapshot = this.turnBaselines.get(absPath)
      if (!snapshot) continue
      out.push({
        path: absPath,
        baseline: snapshot,
        sources: [...touch.sources],
        touchCount: touch.touchCount,
        lastTouchedAt: touch.lastTouchedAt,
      })
    }
    this.turnBaselines.clear()
    this.turnTouched.clear()
    out.sort((a, b) => b.lastTouchedAt - a.lastTouchedAt)
    return out
  }

  /** 将已算好的单轮净改动归档到 ~/.pi/agent/changes/<sessionKey>/turns/<turnId>.json 并触发 LRU 裁剪 */
  saveTurnArchive(cwd: string, files: readonly TurnArchiveFileInput[]): TurnChangesEntryData | undefined {
    if (!this.manifest || !this.activeDirKey || !this.activeSessionId) return undefined
    if (!files.length) {
      // 清掉指针而非历史归档，旧折叠条仍可按 turnId 展开
      if (this.manifest.lastTurnId) {
        delete this.manifest.lastTurnId
        this.manifest.updatedAt = this.now()
        this.writeManifestAtomic(this.activeDirKey, this.manifest)
      }
      return undefined
    }
    this.markActive(this.activeDirKey)

    const ts = this.now()
    const turnId = `t-${ts.toString(36)}-${randomUUID().slice(0, 8)}`
    const archiveFiles: Record<string, TurnFileDiffRecord> = {}
    const entryFiles: TurnFileSummary[] = []

    for (const file of files) {
      archiveFiles[file.path] = {
        path: file.path,
        displayPath: file.displayPath,
        status: file.status,
        added: file.added,
        removed: file.removed,
        sources: [...file.sources],
        touchCount: file.touchCount,
        ...(file.diffText !== undefined ? { diffText: file.diffText } : {}),
        ...(file.note ? { note: file.note } : {}),
      }
      entryFiles.push({
        path: file.path,
        displayPath: file.displayPath,
        status: file.status,
        added: file.added,
        removed: file.removed,
        sources: [...file.sources],
        touchCount: file.touchCount,
        ...(file.note ? { note: file.note } : {}),
      })
    }

    const archive: TurnArchivePayload = {
      version: TURN_ARCHIVE_VERSION,
      sessionId: this.activeSessionId,
      turnId,
      cwd,
      createdAt: ts,
      files: archiveFiles,
    }

    const turnFilePath = join(this.rootDir, this.activeDirKey, 'turns', `${turnId}.json`)
    this.writeFileAtomic(turnFilePath, Buffer.from(JSON.stringify(archive), 'utf8'))

    this.manifest.lastTurnId = turnId
    this.manifest.updatedAt = ts
    this.writeManifestAtomic(this.activeDirKey, this.manifest)
    this.persistedOnDisk = true

    this.prune(ts)

    return {
      version: 1,
      sessionId: this.activeSessionId,
      turnId,
      cwd,
      createdAt: ts,
      files: entryFiles,
    }
  }

  /** 按 sessionId + turnId 读取某轮归档（支持 /reload 尚未触发 session_start 时直接读取） */
  readTurnArchive(sessionId: string, turnId: string): TurnArchivePayload | undefined {
    if (!sessionId || !isSafePathSegment(turnId)) return undefined
    const dirKey = toSessionDirKey(sessionId)
    const file = join(this.rootDir, dirKey, 'turns', `${turnId}.json`)
    try {
      if (!existsSync(file)) return undefined
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
      return parseTurnArchive(raw)
    }
    catch {
      return undefined
    }
  }

  /** 读取当前会话最近一次归档的轮次改动（供 /changes 的 Last turn 视角使用） */
  readLastTurnArchive(): TurnArchivePayload | undefined {
    if (!this.manifest?.lastTurnId || !this.activeSessionId) return undefined
    return this.readTurnArchive(this.activeSessionId, this.manifest.lastTurnId)
  }

  /** 读取某个已追踪文件的会话级首次基线文本 */
  readBaseline(entry: TrackedFileEntry): BaselineReadResult {
    if (entry.baselineKind === 'missing') return { kind: 'missing' }
    if (entry.baselineKind === 'skipped') return { kind: 'skipped', reason: entry.skipReason ?? 'unreadable' }
    if (!this.activeDirKey || !entry.blobName) return { kind: 'skipped', reason: 'unreadable' }

    const blobPath = join(this.rootDir, this.activeDirKey, 'blobs', entry.blobName)
    try {
      const text = readFileSync(blobPath, 'utf8')
      return { kind: 'file', text }
    }
    catch {
      return { kind: 'skipped', reason: 'unreadable' }
    }
  }

  /** 清空当前会话基线与轮次归档并删除对应磁盘缓存目录 */
  clearCurrentSession(headAtStart?: string): boolean {
    if (!this.activeSessionId || !this.activeDirKey) return false
    const dirKey = this.activeDirKey
    const hadData = this.persistedOnDisk || Object.keys(this.manifest?.files ?? {}).length > 0

    this.pendingCalls.clear()
    this.beginTurn()
    this.releaseMarker()
    this.diffCache.clear()
    this.removeSessionDirSafe(dirKey)
    const meta = this.sessions.peek(dirKey)
    if (meta) {
      this.totalBytes = Math.max(0, this.totalBytes - meta.totalBytes)
      this.sessions.delete(dirKey)
    }

    const ts = this.now()
    this.manifest = {
      version: MANIFEST_VERSION,
      sessionId: this.activeSessionId,
      cwd: this.activeCwd,
      createdAt: ts,
      updatedAt: ts,
      ...(headAtStart ? { headAtStart } : {}),
      files: {},
    }
    this.persistedOnDisk = false
    return hadData
  }

  /** 返回当前缓存根目录的全局占用统计 */
  getCacheStats(): CacheStats {
    this.syncFromDisk()
    return {
      rootDir: this.rootDir,
      sessionCount: this.sessions.size,
      totalBytes: this.totalBytes,
      currentFileCount: Object.keys(this.manifest?.files ?? {}).length,
    }
  }

  /**
   * 同步磁盘索引并执行三层裁剪：
   * 1) TTL 过期 + 最大会话数（maxSessions）
   * 2) 全局字节预算（maxTotalBytes）
   * 当前活跃会话受 LRUCache.canEvict 保护，绝不会被误删
   */
  prune(now = this.now()): PruneReport {
    this.syncFromDisk(now)
    const bytesBefore = this.totalBytes
    const ttlMs = this.config.ttlDays * MS_PER_DAY

    let evictedSessions = this.sessions.prune({
      shouldEvict: ({ value }) => now - value.updatedAt >= ttlMs,
      maxSize: this.config.maxSessions,
    })

    if (this.totalBytes > this.config.maxTotalBytes) {
      evictedSessions += this.sessions.prune({
        shouldEvict: () => this.totalBytes > this.config.maxTotalBytes,
      })
    }

    return {
      evictedSessions,
      freedBytes: Math.max(0, bytesBefore - this.totalBytes),
      remainingSessions: this.sessions.size,
      totalBytes: this.totalBytes,
    }
  }

  /** 释放会话活动标记及内存缓存，磁盘缓存按 TTL/LRU 保留供 /resume 使用 */
  dispose(): void {
    this.releaseMarker()
    this.diffCache.clear()
    this.activeSessionId = undefined
    this.activeDirKey = undefined
    this.manifest = undefined
    this.pendingCalls.clear()
    this.beginTurn()
  }

  private recordTurnTouch(absPath: string, source: ChangeSource, snapshot: BaselineSnapshot | undefined): void {
    if (!this.turnBaselines.has(absPath) && snapshot) {
      this.turnBaselines.set(absPath, snapshot)
    }
    const ts = this.now()
    const existing = this.turnTouched.get(absPath)
    if (existing) {
      existing.lastTouchedAt = ts
      existing.touchCount += 1
      if (!existing.sources.includes(source)) existing.sources.push(source)
    }
    else {
      this.turnTouched.set(absPath, {
        sources: [source],
        touchCount: 1,
        lastTouchedAt: ts,
      })
    }
  }

  private snapshotFromOldText(oldText: string | null | undefined): BaselineSnapshot {
    if (oldText === null || oldText === undefined) return { kind: 'missing' }
    const buffer = Buffer.from(oldText, 'utf8')
    if (buffer.length > this.config.maxFileBytes) return { kind: 'skipped', skipReason: 'too-large' }
    if (isBinaryBuffer(buffer)) return { kind: 'skipped', skipReason: 'binary' }
    return { kind: 'file', buffer }
  }

  private captureFileSnapshot(absPath: string): BaselineSnapshot | undefined {
    let stat
    try {
      stat = lstatSync(absPath)
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { kind: 'missing' }
      return { kind: 'skipped', skipReason: 'unreadable' }
    }

    if (stat.isSymbolicLink()) {
      try {
        stat = statSync(absPath)
      }
      catch {
        return { kind: 'missing' }
      }
    }

    if (!stat.isFile()) return undefined
    if (stat.size > this.config.maxFileBytes) {
      return { kind: 'skipped', skipReason: 'too-large' }
    }

    try {
      const buffer = readFileSync(absPath)
      if (buffer.length > this.config.maxFileBytes) {
        return { kind: 'skipped', skipReason: 'too-large' }
      }
      if (isBinaryBuffer(buffer)) {
        return { kind: 'skipped', skipReason: 'binary' }
      }
      return { kind: 'file', buffer }
    }
    catch {
      return { kind: 'skipped', skipReason: 'unreadable' }
    }
  }

  private recordCommittedEntry(absPath: string, source: ChangeSource, snapshot: BaselineSnapshot | undefined): boolean {
    if (!this.manifest || !this.activeDirKey) return false
    this.markActive(this.activeDirKey)
    const ts = this.now()
    const existing = this.manifest.files[absPath]

    if (existing) {
      existing.lastTouchedAt = ts
      existing.touchCount += 1
      if (!existing.sources.includes(source)) existing.sources.push(source)
    }
    else {
      const effective = snapshot ?? { kind: 'skipped', skipReason: 'unreadable' }
      let blobName: string | undefined
      let baselineBytes = 0

      if (effective.kind === 'file') {
        blobName = `${hashFilePath(absPath)}.base`
        const blobsDir = join(this.rootDir, this.activeDirKey, 'blobs')
        this.writeFileAtomic(join(blobsDir, blobName), effective.buffer)
        baselineBytes = effective.buffer.length
      }

      this.manifest.files[absPath] = {
        path: absPath,
        baselineKind: effective.kind,
        ...(effective.kind === 'skipped' ? { skipReason: effective.skipReason } : {}),
        ...(blobName ? { blobName } : {}),
        baselineBytes,
        firstTouchedAt: ts,
        lastTouchedAt: ts,
        touchCount: 1,
        sources: [source],
      }
    }

    this.manifest.updatedAt = ts
    this.writeManifestAtomic(this.activeDirKey, this.manifest)
    this.persistedOnDisk = true

    this.prune(ts)
    return true
  }

  /** 首次落盘或恢复已有会话时登记。每个实例独立持有，崩溃后由进程存活检查回收 */
  private markActive(dirKey: string): void {
    if (this.activeMarker) return
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
    const dir = join(this.rootDir, dirKey)
    const marker = join(dir, `.active-${process.pid}-${randomUUID()}`)
    // 与淘汰时的“检查 + 移走”互斥，避免读到即将被删除的基线
    const release = this.lockCacheEntry(dirKey)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(marker, '', { mode: 0o600 })
      this.activeMarker = marker
    }
    finally {
      release()
    }
  }

  private releaseMarker(): void {
    if (!this.activeMarker) return
    rmSync(this.activeMarker, { force: true })
    this.activeMarker = undefined
  }

  private lockCacheEntry(dirKey: string) {
    return lockfile.lockSync(join(this.rootDir, `.${dirKey}`), { realpath: false })
  }

  private evictInactive(dirKey: string): boolean {
    if (!isSafePathSegment(dirKey)) return false
    const dir = join(this.rootDir, dirKey)
    const trash = `.evicted-${randomUUID()}`
    try {
      const release = this.lockCacheEntry(dirKey)
      try {
        for (const file of readdirSync(dir)) {
          const match = /^\.active-(\d+)-/.exec(file)
          if (!match) continue
          try {
            process.kill(Number(match[1]), 0)
            return false
          }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false
          }
        }
        renameSync(dir, join(this.rootDir, trash))
      }
      finally {
        release()
      }
    }
    catch {
      // 其他进程正在恢复或清理，交给下次 prune
      return false
    }
    this.removeSessionDirSafe(trash)
    return true
  }

  private syncFromDisk(now = this.now()): void {
    this.sessions.clear()
    this.totalBytes = 0
    if (!existsSync(this.rootDir)) return

    let dirEntries
    try {
      dirEntries = readdirSync(this.rootDir, { withFileTypes: true })
    }
    catch {
      return
    }

    const loaded: Array<{ dirKey: string; meta: SessionIndexMeta }> = []
    for (const entry of dirEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const dirKey = entry.name
      const dirPath = join(this.rootDir, dirKey)
      const manifest = this.readManifestFromDisk(dirKey)

      if (!manifest) {
        if (dirKey !== this.activeDirKey) {
          try {
            const st = statSync(dirPath)
            if (now - st.mtimeMs >= ORPHAN_GRACE_MS) {
              this.evictInactive(dirKey)
            }
          }
          catch { /* 已被外部删除 */ }
        }
        continue
      }

      const bytes = measureDirBytes(dirPath)
      loaded.push({
        dirKey,
        meta: {
          sessionId: manifest.sessionId,
          updatedAt: manifest.updatedAt,
          totalBytes: bytes,
        },
      })
    }

    loaded.sort((a, b) => a.meta.updatedAt - b.meta.updatedAt)
    for (const item of loaded) {
      this.sessions.set(item.dirKey, item.meta, { touch: false, evict: false })
      this.totalBytes += item.meta.totalBytes
    }
  }

  private readManifestFromDisk(dirKey: string): SessionManifest | undefined {
    const file = join(this.rootDir, dirKey, 'manifest.json')
    try {
      if (!existsSync(file)) return undefined
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
      return parseManifest(raw)
    }
    catch {
      return undefined
    }
  }

  private writeManifestAtomic(dirKey: string, manifest: SessionManifest): void {
    const file = join(this.rootDir, dirKey, 'manifest.json')
    this.writeFileAtomic(file, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'))
  }

  private writeFileAtomic(targetPath: string, content: Buffer): void {
    const dir = resolve(targetPath, '..')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${targetPath}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, content, { mode: 0o600 })
      renameSync(tmp, targetPath)
    }
    finally {
      rmSync(tmp, { force: true })
    }
  }

  private removeSessionDirSafe(dirKey: string): void {
    if (!isSafePathSegment(dirKey)) return
    try {
      rmSync(join(this.rootDir, dirKey), { recursive: true, force: true })
    }
    catch { /* 尽力清理 */ }
  }
}

function measureDirBytes(dirPath: string): number {
  let sum = 0
  let entries
  try {
    entries = readdirSync(dirPath, { withFileTypes: true })
  }
  catch {
    return 0
  }
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      sum += measureDirBytes(full)
    }
    else if (entry.isFile()) {
      try {
        sum += statSync(full).size
      }
      catch { /* 忽略并发删除 */ }
    }
  }
  return sum
}

function parseManifest(raw: unknown): SessionManifest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.version !== MANIFEST_VERSION) return undefined
  if (typeof obj.sessionId !== 'string' || !obj.sessionId) return undefined
  if (typeof obj.cwd !== 'string') return undefined
  if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt)) return undefined
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt)) return undefined
  if (!obj.files || typeof obj.files !== 'object' || Array.isArray(obj.files)) return undefined

  const files: Record<string, TrackedFileEntry> = {}
  for (const [key, value] of Object.entries(obj.files as Record<string, unknown>)) {
    const entry = parseTrackedFileEntry(value)
    if (entry) files[key] = entry
  }

  return {
    version: MANIFEST_VERSION,
    sessionId: obj.sessionId,
    cwd: obj.cwd,
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
    ...(typeof obj.headAtStart === 'string' && obj.headAtStart ? { headAtStart: obj.headAtStart } : {}),
    ...(typeof obj.lastTurnId === 'string' && obj.lastTurnId ? { lastTurnId: obj.lastTurnId } : {}),
    files,
  }
}

function parseTrackedFileEntry(raw: unknown): TrackedFileEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.path !== 'string' || !obj.path) return undefined
  const kind = obj.baselineKind
  if (kind !== 'file' && kind !== 'missing' && kind !== 'skipped') return undefined
  if (typeof obj.firstTouchedAt !== 'number' || typeof obj.lastTouchedAt !== 'number') return undefined

  const sources = Array.isArray(obj.sources)
    ? obj.sources.filter((s): s is ChangeSource => s === 'edit' || s === 'write' || s === 'acp')
    : []
  const skipReason = obj.skipReason === 'binary' || obj.skipReason === 'too-large' || obj.skipReason === 'unreadable'
    ? obj.skipReason
    : undefined

  return {
    path: obj.path,
    baselineKind: kind,
    ...(skipReason ? { skipReason } : {}),
    ...(typeof obj.blobName === 'string' && obj.blobName ? { blobName: obj.blobName } : {}),
    baselineBytes: typeof obj.baselineBytes === 'number' && obj.baselineBytes >= 0 ? obj.baselineBytes : 0,
    firstTouchedAt: obj.firstTouchedAt,
    lastTouchedAt: obj.lastTouchedAt,
    touchCount: typeof obj.touchCount === 'number' && obj.touchCount > 0 ? obj.touchCount : 1,
    sources,
  }
}

function parseTurnArchive(raw: unknown): TurnArchivePayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.version !== TURN_ARCHIVE_VERSION) return undefined
  if (typeof obj.sessionId !== 'string' || !obj.sessionId) return undefined
  if (typeof obj.turnId !== 'string' || !obj.turnId) return undefined
  if (typeof obj.cwd !== 'string') return undefined
  if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt)) return undefined
  if (!obj.files || typeof obj.files !== 'object' || Array.isArray(obj.files)) return undefined

  const files: Record<string, TurnFileDiffRecord> = {}
  for (const [key, value] of Object.entries(obj.files as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    if (typeof rec.path !== 'string' || typeof rec.displayPath !== 'string') continue
    const status = rec.status
    if (status !== 'added' && status !== 'modified' && status !== 'deleted' && status !== 'renamed') continue
    files[key] = {
      path: rec.path,
      displayPath: rec.displayPath,
      status,
      added: typeof rec.added === 'number' && Number.isFinite(rec.added) ? rec.added : 0,
      removed: typeof rec.removed === 'number' && Number.isFinite(rec.removed) ? rec.removed : 0,
      sources: Array.isArray(rec.sources)
        ? rec.sources.filter((s): s is ChangeSource => s === 'edit' || s === 'write' || s === 'acp')
        : [],
      touchCount: typeof rec.touchCount === 'number' && rec.touchCount > 0 ? rec.touchCount : 1,
      ...(typeof rec.diffText === 'string' ? { diffText: rec.diffText } : {}),
      ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
    }
  }

  return {
    version: TURN_ARCHIVE_VERSION,
    sessionId: obj.sessionId,
    turnId: obj.turnId,
    cwd: obj.cwd,
    createdAt: obj.createdAt,
    files,
  }
}

export type ChangeSource = 'edit' | 'write' | 'acp'

export type BaselineSkipReason = 'binary' | 'too-large' | 'unreadable'

export type TurnFileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export type BaselineSnapshot =
  | { kind: 'file'; buffer: Buffer }
  | { kind: 'missing' }
  | { kind: 'skipped'; skipReason: BaselineSkipReason }

export type BaselineReadResult =
  | { kind: 'file'; text: string }
  | { kind: 'missing' }
  | { kind: 'skipped'; reason: BaselineSkipReason }

export interface TrackedFileEntry {
  path: string
  baselineKind: 'file' | 'missing' | 'skipped'
  skipReason?: BaselineSkipReason
  blobName?: string
  baselineBytes: number
  firstTouchedAt: number
  lastTouchedAt: number
  touchCount: number
  sources: ChangeSource[]
}

export interface SessionManifest {
  version: 1
  sessionId: string
  cwd: string
  createdAt: number
  updatedAt: number
  headAtStart?: string
  lastTurnId?: string
  files: Record<string, TrackedFileEntry>
}

export interface ActiveTurnFileSnapshot {
  path: string
  baseline: BaselineSnapshot
  sources: ChangeSource[]
  touchCount: number
  lastTouchedAt: number
}

export interface TurnFileSummary {
  path: string
  displayPath: string
  status: TurnFileStatus
  added: number
  removed: number
  sources: ChangeSource[]
  touchCount: number
  note?: string
}

export interface TurnArchiveFileInput extends TurnFileSummary {
  diffText?: string
}

export interface TurnFileDiffRecord extends TurnFileSummary {
  diffText?: string
}

export interface TurnArchivePayload {
  version: 1
  sessionId: string
  turnId: string
  cwd: string
  createdAt: number
  files: Record<string, TurnFileDiffRecord>
}

/** 写入 Pi 会话时间线的极轻量单轮改动摘要（不含 diff 正文，不进 LLM 上下文） */
export interface TurnChangesEntryData {
  version: 1
  sessionId: string
  turnId: string
  cwd: string
  createdAt: number
  files: TurnFileSummary[]
}

export interface PruneReport {
  evictedSessions: number
  freedBytes: number
  remainingSessions: number
  totalBytes: number
}

export interface CacheStats {
  rootDir: string
  sessionCount: number
  totalBytes: number
  currentFileCount: number
}

export interface ChangesStoreOptions {
  /** 自定义缓存根目录（测试隔离用） @default join(getAgentDir(), 'changes') */
  rootDir?: string
  /** 注入时钟函数便于单测验证 TTL */
  now?: () => number
}

interface PendingCallCapture {
  path: string
  source: ChangeSource
  sessionSnapshot?: BaselineSnapshot
  turnSnapshot?: BaselineSnapshot
}

interface ActiveTurnTouch {
  sources: ChangeSource[]
  touchCount: number
  lastTouchedAt: number
}

interface SessionIndexMeta {
  sessionId: string
  updatedAt: number
  totalBytes: number
}
