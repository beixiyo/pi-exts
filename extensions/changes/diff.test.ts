import { generateDiffString } from '@earendil-works/pi-coding-agent'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULTS } from './config'
import { collectGitChanges, collectSessionChanges, computeTurnChanges, parsePorcelainZ, readGitHead, runGitReadOnly } from './diff'
import { ChangesStore } from './store'
import { TextDiffCache } from './text-diff'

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

describe('session 净改动计算', () => {
  it('对有多个变更片段、空行和 EOF 差异的小文件保持 Pi 行号与上下文', () => {
    const cache = new TextDiffCache()
    const before = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl'
    const after = 'a\nb\n\nc\nd\ne\nf\ng\nh\nX\nY\nj\nk\nl\n'
    for (const context of [0, 1, 3, 8]) {
      const result = cache.batch(context)(before, after)
      expect(result).toMatchObject({ diffText: generateDiffString(before, after, context).diff })
    }
  })

  it('整文件重写超过预算时保留文件与明确提示，随后的小改动不受缓存影响', async () => {
    const rootDir = makeTempDir('pi-changes-budget-')
    const cwd = makeTempDir('pi-changes-work-')
    const store = new ChangesStore(DEFAULTS, { rootDir })
    const file = join(cwd, 'large.ts')
    const lines = Array.from({ length: 3000 }, (_, i) => `before ${i}\n`).join('')
    writeFileSync(file, lines)
    store.activateSession('budget', cwd)
    store.prepareCapture('rewrite', file, 'write')
    writeFileSync(file, lines.replaceAll('before', 'after'))
    store.commitCapture('rewrite', true)
    const changes = computeTurnChanges(store.takeActiveTurnSnapshots(), cwd, DEFAULTS, store.diffCache)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ status: 'modified', note: expect.stringContaining('Diff budget exceeded') })
    const [item] = collectSessionChanges(store, cwd, DEFAULTS)
    expect(await item!.loadDiff()).toEqual({ note: changes[0]!.note })

    writeFileSync(file, lines.replace('before 20\n', 'updated\n'))
    const [updated] = collectSessionChanges(store, cwd, DEFAULTS)
    expect(updated).toMatchObject({ added: 1, removed: 1 })
    expect((await updated!.loadDiff()).diffText).toContain('+  21 updated')
    store.dispose()
  })

  it('准确识别新增、修改、删除，并自动隐去改回原样或新建后又删的文件', async () => {
    const rootDir = makeTempDir('pi-changes-root-')
    const workDir = makeTempDir('pi-changes-work-')

    const modFile = join(workDir, 'mod.ts')
    const delFile = join(workDir, 'del.ts')
    const revertFile = join(workDir, 'revert.ts')
    const newFile = join(workDir, 'new.ts')
    const ghostFile = join(workDir, 'ghost.ts')

    writeFileSync(modFile, 'line1\nold\nline3\n', 'utf8')
    writeFileSync(delFile, 'gone1\ngone2\n', 'utf8')
    writeFileSync(revertFile, 'same\n', 'utf8')

    let now = 1000
    const store = new ChangesStore(DEFAULTS, { rootDir, now: () => now })
    store.activateSession('s-diff', workDir)

    // 修改 mod.ts 两次，净 diff 应从首次基线计算
    store.prepareCapture('c1', 'mod.ts', 'edit')
    writeFileSync(modFile, 'line1\nmid\nline3\n', 'utf8')
    store.commitCapture('c1', true)

    now = 2000
    store.prepareCapture('c2', 'mod.ts', 'edit')
    writeFileSync(modFile, 'line1\nnew1\nnew2\nline3\n', 'utf8')
    store.commitCapture('c2', true)

    // del.ts 曾被记录，之后被删
    now = 3000
    store.prepareCapture('c3', 'del.ts', 'edit')
    store.commitCapture('c3', true)
    unlinkSync(delFile)

    // revert.ts 修改后又改回与基线完全一致
    now = 4000
    store.prepareCapture('c4', 'revert.ts', 'edit')
    writeFileSync(revertFile, 'changed\n', 'utf8')
    store.commitCapture('c4', true)
    writeFileSync(revertFile, 'same\n', 'utf8')

    // new.ts 新建
    now = 5000
    store.prepareCapture('c5', 'new.ts', 'write')
    writeFileSync(newFile, 'export const a = 1\nexport const b = 2\n', 'utf8')
    store.commitCapture('c5', true)

    // ghost.ts 新建后又删掉
    now = 6000
    store.prepareCapture('c6', 'ghost.ts', 'write')
    writeFileSync(ghostFile, 'temp\n', 'utf8')
    store.commitCapture('c6', true)
    unlinkSync(ghostFile)

    const items = collectSessionChanges(store, workDir, DEFAULTS)
    expect(items.map((item) => [item.displayPath, item.status, item.added, item.removed])).toEqual([
      ['new.ts', 'added', 2, 0],
      ['del.ts', 'deleted', 0, 2],
      ['mod.ts', 'modified', 2, 1],
    ])

    const modDiff = await items[2]!.loadDiff()
    expect(modDiff.diffText).toContain('-2 old')
    expect(modDiff.diffText).toContain('+2 new1')
    expect(modDiff.diffText).toContain('+3 new2')

    const newDiff = await items[0]!.loadDiff()
    expect(newDiff.diffText).toContain('+1 export const a = 1')

    const delDiff = await items[1]!.loadDiff()
    expect(delDiff.diffText).toContain('-1 gone1')
  })
})

describe('只读 git 视图与安全红线', () => {
  it('拒绝执行任何非白名单 git 子命令', async () => {
    const dir = makeTempDir('pi-changes-git-guard-')
    await expect(runGitReadOnly(['add', '.'], dir)).rejects.toThrow(/non-whitelisted/)
    await expect(runGitReadOnly(['checkout', '--', 'a.ts'], dir)).rejects.toThrow(/non-whitelisted/)
    await expect(runGitReadOnly(['stash'], dir)).rejects.toThrow(/non-whitelisted/)
    await expect(runGitReadOnly(['reset', '--hard'], dir)).rejects.toThrow(/non-whitelisted/)
  })

  it('Git 状态读取失败与已确认干净的工作区返回不同结果', async () => {
    const repo = makeTempDir('pi-changes-git-failure-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const clean = await collectGitChanges(repo, new Set(), DEFAULTS)
    expect(clean.items).toEqual([])
    expect(clean.error).toBeUndefined()
    const indexFile = join(makeTempDir('pi-changes-test-index-'), 'index')
    writeFileSync(indexFile, 'invalid')
    vi.stubEnv('GIT_INDEX_FILE', indexFile)
    try {
      const failed = await collectGitChanges(repo, new Set(), DEFAULTS)
      expect(failed.error).toContain('Git status failed')
    }
    finally {
      vi.unstubAllEnvs()
    }
  })

  it('正确解析 porcelain -z（含空格、中文与重命名）', () => {
    const parsed = parsePorcelainZ(' M src/a b.ts\0R  new name.ts\0old name.ts\0?? docs/中文.md\0')
    expect(parsed).toEqual([
      { xy: ' M', path: 'src/a b.ts' },
      { xy: 'R ', path: 'new name.ts', origPath: 'old name.ts' },
      { xy: '??', path: 'docs/中文.md' },
    ])
  })

  it('只读查看真实临时 git 仓库的工作区改动并区分本会话标记，不修改 git 状态', async () => {
    const repo = makeTempDir('pi-changes-git-repo-')
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')

    const tracked = join(repo, 'app.ts')
    const userDirty = join(repo, 'user.ts')
    writeFileSync(tracked, 'const a = 1\n', 'utf8')
    writeFileSync(userDirty, 'const u = 1\n', 'utf8')
    git('add', '.')
    git('commit', '-q', '-m', 'init')

    const headBefore = await readGitHead(repo)
    expect(headBefore).toBeTruthy()

    // 模拟用户已有未提交改动 + 会话改了 app.ts + 新建未跟踪文件
    writeFileSync(userDirty, 'const u = 2\n', 'utf8')
    writeFileSync(tracked, 'const a = 2\nconst b = 3\n', 'utf8')
    const untracked = join(repo, 'fresh.ts')
    writeFileSync(untracked, 'hello\n', 'utf8')

    const statusBefore = git('status', '--porcelain=v1')
    const res = await collectGitChanges(repo, new Set([tracked]), DEFAULTS)

    expect(res.inGitRepo).toBe(true)
    expect(res.items.map((item) => [item.displayPath, item.status, item.inSession])).toEqual([
      ['app.ts', 'modified', true],
      ['fresh.ts', 'added', false],
      ['user.ts', 'modified', false],
    ])

    const appDiff = await res.items[0]!.loadDiff()
    expect(appDiff.diffText).toContain('-1 const a = 1')
    expect(appDiff.diffText).toContain('+1 const a = 2')

    const freshDiff = await res.items[1]!.loadDiff()
    expect(freshDiff.diffText).toContain('+1 hello')

    // 确认 git 状态与 HEAD 完全未受任何影响
    expect(git('status', '--porcelain=v1')).toBe(statusBefore)
    expect(await readGitHead(repo)).toBe(headBefore)
  })
})
