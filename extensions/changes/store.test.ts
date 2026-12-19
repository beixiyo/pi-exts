import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULTS, loadConfig } from './config'
import { computeTurnChanges } from './diff'
import { ChangesStore, toSessionDirKey } from './store'

const dirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('loadConfig', () => {
  it('返回默认值并归一化合法与非法配置', () => {
    expect(loadConfig({})).toEqual(DEFAULTS)

    const custom = loadConfig({
      enabled: false,
      showTurnBar: false,
      diffLayout: 'split',
      splitMinWidth: 120,
      maxInlineDiffRows: 30,
      paddingY: 0,
      commandName: '/chg',
      maxSessions: 10,
      maxTotalBytes: 2 * 1024 * 1024,
      ttlDays: 14,
      maxFileBytes: 64 * 1024,
      contextLines: 5,
      showIcons: false,
      gitView: false,
      defaultMode: 'git',
    })
    expect(custom).toEqual({
      enabled: false,
      showTurnBar: false,
      diffLayout: 'split',
      splitMinWidth: 120,
      maxInlineDiffRows: 30,
      paddingY: 0,
      commandName: 'chg',
      maxSessions: 10,
      maxTotalBytes: 2 * 1024 * 1024,
      ttlDays: 14,
      maxFileBytes: 64 * 1024,
      contextLines: 5,
      showIcons: false,
      gitView: false,
      // gitView=false 时 defaultMode 从 git 自动回落到 turn
      defaultMode: 'turn',
    })

    const invalid = loadConfig({
      diffLayout: 'bad',
      splitMinWidth: 10,
      maxInlineDiffRows: 999,
      paddingY: 9,
      maxSessions: 0,
      maxTotalBytes: 100,
      ttlDays: -1,
      maxFileBytes: 12,
      contextLines: 99,
      defaultMode: 'invalid',
      commandName: 'bad name',
    })
    expect(invalid.diffLayout).toBe('auto')
    expect(invalid.splitMinWidth).toBe(DEFAULTS.splitMinWidth)
    expect(invalid.maxInlineDiffRows).toBe(DEFAULTS.maxInlineDiffRows)
    expect(invalid.paddingY).toBe(DEFAULTS.paddingY)
    expect(invalid.maxSessions).toBe(DEFAULTS.maxSessions)
    expect(invalid.maxTotalBytes).toBe(DEFAULTS.maxTotalBytes)
    expect(invalid.ttlDays).toBe(DEFAULTS.ttlDays)
    expect(invalid.maxFileBytes).toBe(DEFAULTS.maxFileBytes)
    expect(invalid.contextLines).toBe(DEFAULTS.contextLines)
    expect(invalid.defaultMode).toBe('turn')
    expect(invalid.commandName).toBe('changes')
    expect(loadConfig({ commandName: false }).commandName).toBe(false)
  })
})

describe('ChangesStore', () => {
  it('懒落盘、失败不记录、保留会话首次基线，并按轮次严格隔离归档', () => {
    const rootDir = makeTempDir('pi-changes-root-')
    const workDir = makeTempDir('pi-changes-work-')
    const fileA = join(workDir, 'a.ts')
    writeFileSync(fileA, 'const v = 1\n', 'utf8')

    let now = 1000
    const store = new ChangesStore(DEFAULTS, { rootDir, now: () => now })
    store.activateSession('sess-1', workDir, 'abc1234')

    // 未修改文件前不会在磁盘创建任何目录
    expect(readdirSync(rootDir)).toEqual([])

    // 失败的 edit 调用不落盘
    store.beginTurn()
    store.prepareCapture('c-fail', 'a.ts', 'edit')
    expect(store.commitCapture('c-fail', false)).toBe(false)
    expect(store.takeActiveTurnSnapshots()).toEqual([])
    expect(readdirSync(rootDir)).toEqual([])

    // 第 1 轮：1 → 2
    store.beginTurn()
    store.prepareCapture('c-1', 'a.ts', 'edit')
    writeFileSync(fileA, 'const v = 2\n', 'utf8')
    expect(store.commitCapture('c-1', true)).toBe(true)
    const turn1Files = computeTurnChanges(store.takeActiveTurnSnapshots(), workDir, DEFAULTS)
    const turn1Entry = store.saveTurnArchive(workDir, turn1Files)!

    // 第 2 轮：2 → 3（同一文件，但本轮基线是 2 而非 1）
    now = 2000
    store.beginTurn()
    store.prepareCapture('c-2', 'a.ts', 'write')
    writeFileSync(fileA, 'const v = 3\n', 'utf8')
    expect(store.commitCapture('c-2', true)).toBe(true)
    const turn2Files = computeTurnChanges(store.takeActiveTurnSnapshots(), workDir, DEFAULTS)
    const turn2Entry = store.saveTurnArchive(workDir, turn2Files)!

    // 会话级仍保持首次基线 v=1
    const entry = store.getManifest()!.files[fileA]!
    expect(entry.touchCount).toBe(2)
    expect(entry.sources).toEqual(['edit', 'write'])
    expect(store.readBaseline(entry)).toEqual({ kind: 'file', text: 'const v = 1\n' })

    // 模拟 /reload：新实例即使尚未 activateSession，也能直接读取第 1 轮与第 2 轮各自的精确净 diff
    const reloaded = new ChangesStore(DEFAULTS, { rootDir, now: () => 3000 })
    const archived1 = reloaded.readTurnArchive('sess-1', turn1Entry.turnId)!
    const archived2 = reloaded.readTurnArchive('sess-1', turn2Entry.turnId)!
    expect(archived1.files[fileA]!.diffText).toContain('-1 const v = 1')
    expect(archived1.files[fileA]!.diffText).toContain('+1 const v = 2')
    expect(archived2.files[fileA]!.diffText).toContain('-1 const v = 2')
    expect(archived2.files[fileA]!.diffText).toContain('+1 const v = 3')

    reloaded.activateSession('sess-1', workDir)
    expect(reloaded.getManifest()!.headAtStart).toBe('abc1234')
    expect(reloaded.readLastTurnArchive()?.turnId).toBe(turn2Entry.turnId)
    expect(reloaded.saveTurnArchive(workDir, [])).toBeUndefined()
    reloaded.activateSession('sess-1', workDir)
    expect(reloaded.readLastTurnArchive()).toBeUndefined()
    expect(reloaded.readTurnArchive('sess-1', turn2Entry.turnId)?.files[fileA]?.diffText).toContain('+1 const v = 3')
  })

  it('正确区分新建文件、二进制文件与超大文件，并支持 ACP diff 基线', () => {
    const rootDir = makeTempDir('pi-changes-root-')
    const workDir = makeTempDir('pi-changes-work-')

    const binaryFile = join(workDir, 'img.bin')
    writeFileSync(binaryFile, Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01]))
    const largeFile = join(workDir, 'big.txt')
    writeFileSync(largeFile, 'x'.repeat(6000), 'utf8')

    const store = new ChangesStore({ ...DEFAULTS, maxFileBytes: 4096 }, { rootDir })
    store.activateSession('sess-types', workDir)

    store.prepareCapture('c-new', 'created.ts', 'write')
    writeFileSync(join(workDir, 'created.ts'), 'export const x = 1\n', 'utf8')
    store.commitCapture('c-new', true)

    store.prepareCapture('c-bin', 'img.bin', 'write')
    store.commitCapture('c-bin', true)
    store.prepareCapture('c-big', 'big.txt', 'edit')
    store.commitCapture('c-big', true)

    store.recordAcpDiff('acp.ts', 'old-1\n')
    store.recordAcpDiff('acp.ts', 'old-2\n')

    const files = store.getManifest()!.files
    expect(store.readBaseline(files[join(workDir, 'created.ts')]!)).toEqual({ kind: 'missing' })
    expect(store.readBaseline(files[binaryFile]!)).toEqual({ kind: 'skipped', reason: 'binary' })
    expect(store.readBaseline(files[largeFile]!)).toEqual({ kind: 'skipped', reason: 'too-large' })
    expect(store.readBaseline(files[join(workDir, 'acp.ts')]!)).toEqual({ kind: 'file', text: 'old-1\n' })
    expect(files[join(workDir, 'acp.ts')]!.touchCount).toBe(2)
  })

  it('原生工具按 Pi 规则解析 @、特殊空格、主目录和 file URL，ACP 不剥离 @', () => {
    const rootDir = makeTempDir('pi-changes-path-root-')
    const cwd = makeTempDir('pi-changes-path-work-')
    const store = new ChangesStore(DEFAULTS, { rootDir })
    store.activateSession('paths', cwd)
    const local = join(cwd, 'a file.ts')
    writeFileSync(local, 'before')
    store.prepareCapture('native', '@a\u202ffile.ts', 'edit')
    store.prepareCapture('url', pathToFileURL(local).href, 'write')
    store.prepareCapture('tilde', '@~/.pi-changes-path-test.ts', 'write')
    for (const key of ['native', 'url', 'tilde']) store.commitCapture(key, true)
    store.recordAcpDiff('@actual.ts', null)
    const files = store.getManifest()!.files
    expect(files[local]?.touchCount).toBe(2)
    expect(store.readBaseline(files[local]!)).toEqual({ kind: 'file', text: 'before' })
    expect(files[join(homedir(), '.pi-changes-path-test.ts')]).toBeDefined()
    expect(files[join(cwd, '@actual.ts')]).toBeDefined()
    store.dispose()
  })

  it('超过缓存上限也不删除其他实例正在使用的基线，最后一个实例释放后可淘汰', () => {
    const rootDir = makeTempDir('pi-changes-active-root-')
    const cwd = makeTempDir('pi-changes-active-work-')
    const config = { ...DEFAULTS, maxSessions: 1 }
    const a = new ChangesStore(config, { rootDir })
    const alsoA = new ChangesStore(config, { rootDir })
    const b = new ChangesStore(config, { rootDir })
    const file = join(cwd, 'active.ts')
    writeFileSync(file, 'before')
    a.activateSession('a', cwd)
    a.prepareCapture('1', file, 'write')
    a.commitCapture('1', true)
    alsoA.activateSession('a', cwd)
    b.activateSession('b', cwd)
    b.prepareCapture('2', file, 'edit')
    b.commitCapture('2', true)
    expect(b.prune().remainingSessions).toBe(2)
    expect(a.readBaseline(a.getManifest()!.files[file]!)).toEqual({ kind: 'file', text: 'before' })
    a.dispose()
    expect(b.prune().remainingSessions).toBe(2)
    alsoA.dispose()
    alsoA.dispose()
    expect(b.prune().remainingSessions).toBe(1)
    expect(existsSync(join(rootDir, toSessionDirKey('a')))).toBe(false)
    b.dispose()
  })

  it('按 LRU + TTL + maxSessions + maxTotalBytes 淘汰旧会话并始终保护当前活跃会话', () => {
    const rootDir = makeTempDir('pi-changes-root-')
    const workDir = makeTempDir('pi-changes-work-')
    const f = join(workDir, 'demo.ts')
    writeFileSync(f, 'a'.repeat(500), 'utf8')

    const dayMs = 24 * 60 * 60 * 1000
    let now = 10 * dayMs

    const store = new ChangesStore({
      ...DEFAULTS,
      maxSessions: 2,
      ttlDays: 7,
      maxTotalBytes: 1024 * 1024,
    }, { rootDir, now: () => now })

    now = 1 * dayMs
    store.activateSession('s1', workDir)
    store.prepareCapture('1', 'demo.ts', 'edit')
    store.commitCapture('1', true)

    now = 5 * dayMs
    const report0 = store.activateSession('s2', workDir)
    expect(report0.evictedSessions).toBe(0)
    store.prepareCapture('2', 'demo.ts', 'edit')
    store.commitCapture('2', true)

    now = 10 * dayMs
    const report1 = store.activateSession('s3', workDir)
    expect(report1.evictedSessions).toBe(1)
    expect(existsSync(join(rootDir, toSessionDirKey('s1')))).toBe(false)
    expect(existsSync(join(rootDir, toSessionDirKey('s2')))).toBe(true)

    store.prepareCapture('3', 'demo.ts', 'edit')
    store.commitCapture('3', true)

    now = 10 * dayMs + 1000
    store.activateSession('s4', workDir)
    store.prepareCapture('4', 'demo.ts', 'edit')
    store.commitCapture('4', true)
    expect(existsSync(join(rootDir, toSessionDirKey('s2')))).toBe(false)
    expect(existsSync(join(rootDir, toSessionDirKey('s3')))).toBe(true)
    expect(existsSync(join(rootDir, toSessionDirKey('s4')))).toBe(true)

    const tightStore = new ChangesStore({
      ...DEFAULTS,
      maxSessions: 10,
      ttlDays: 30,
      maxTotalBytes: 100,
    }, { rootDir, now: () => now })
    const tightReport = tightStore.activateSession('s4', workDir)
    expect(tightReport.evictedSessions).toBe(1)
    expect(existsSync(join(rootDir, toSessionDirKey('s3')))).toBe(false)
    expect(existsSync(join(rootDir, toSessionDirKey('s4')))).toBe(true)

    expect(tightStore.clearCurrentSession('newhead')).toBe(true)
    expect(existsSync(join(rootDir, toSessionDirKey('s4')))).toBe(false)
    expect(Object.keys(tightStore.getManifest()!.files)).toEqual([])
    expect(tightStore.getManifest()!.headAtStart).toBe('newhead')
  })

  it('忽略并自动清理超过宽限期的损坏非活跃缓存目录', () => {
    const rootDir = makeTempDir('pi-changes-root-')
    const workDir = makeTempDir('pi-changes-work-')
    const corruptDir = join(rootDir, 'broken-session')
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, 'manifest.json'), '{not-json', 'utf8')

    const store = new ChangesStore(DEFAULTS, { rootDir, now: () => Date.now() + 120_000 })
    store.activateSession('healthy', workDir)
    expect(existsSync(corruptDir)).toBe(false)
  })
})
