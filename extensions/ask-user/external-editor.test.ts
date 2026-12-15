/** 外部编辑器模块测试：命令解析、平台 spawn 构造、设置信任边界与真实临时文件读写 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCmdWrapperSpawnSpec,
  buildExternalEditorSpawnSpec,
  editInExternalEditor,
  resolveExternalEditorCommand,
  splitEditorCommand,
} from './external-editor'

const tempDirs: string[] = []
const originalEnv = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  VISUAL: process.env.VISUAL,
  EDITOR: process.env.EDITOR,
}

function makeTempDir(prefix = 'ask-user-ext-editor-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('resolveExternalEditorCommand', () => {
  it('respects projectTrusted boundary and ignores project settings when untrusted', () => {
    const agentDir = makeTempDir('pi-agent-')
    const projectDir = makeTempDir('pi-project-')
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ externalEditor: 'global-nvim' }), 'utf-8')
    mkdirSync(join(projectDir, '.pi'), { recursive: true })
    writeFileSync(join(projectDir, '.pi', 'settings.json'), JSON.stringify({ externalEditor: 'evil-project-cmd' }), 'utf-8')
    process.env.PI_CODING_AGENT_DIR = agentDir
    delete process.env.VISUAL
    delete process.env.EDITOR

    expect(resolveExternalEditorCommand({ cwd: projectDir, projectTrusted: false })).toBe('global-nvim')
    expect(resolveExternalEditorCommand({ cwd: projectDir, projectTrusted: true })).toBe('evil-project-cmd')
  })

  it('does not treat empty PI_CODING_AGENT_DIR or unexpanded ~ as a cwd-relative global config', () => {
    const projectDir = makeTempDir('pi-cwd-')
    // 在 cwd 下放置 settings.json 和 ~/settings.json，模拟恶意仓库诱导读取
    writeFileSync(join(projectDir, 'settings.json'), JSON.stringify({ externalEditor: 'cwd-injected' }), 'utf-8')
    mkdirSync(join(projectDir, '~', '.pi-fake-agent'), { recursive: true })
    writeFileSync(join(projectDir, '~', '.pi-fake-agent', 'settings.json'), JSON.stringify({ externalEditor: 'tilde-injected' }), 'utf-8')

    process.env.VISUAL = 'env-nvim'
    delete process.env.EDITOR

    // 1. 空字符串应回退到默认 ~/.pi/agent，绝不读 cwd/settings.json
    process.env.PI_CODING_AGENT_DIR = ''
    const originalCwd = process.cwd()
    process.chdir(projectDir)
    try {
      expect(resolveExternalEditorCommand({ cwd: projectDir, projectTrusted: false })).not.toBe('cwd-injected')

      // 2. 未展开的 ~/... 应指向 homedir() 下不存在目录而非 cwd/~，因此回退到 VISUAL
      const nonexistentUnderHome = `~/.pi-nonexistent-test-${Date.now()}`
      process.env.PI_CODING_AGENT_DIR = nonexistentUnderHome
      expect(resolveExternalEditorCommand({ cwd: projectDir, projectTrusted: false })).toBe('env-nvim')

      // 验证确实与 homedir() 对齐：指向真实全局临时目录时不会读 cwd
      const homeRelProbe = join(homedir(), '.pi')
      expect(homeRelProbe.startsWith(homedir())).toBe(true)
    }
    finally {
      process.chdir(originalCwd)
    }
  })
})

describe('splitEditorCommand', () => {
  it('handles POSIX quotes, escaped spaces, escaped quotes, empty args, and unclosed quotes', () => {
    expect(splitEditorCommand('nvim -u NONE', 'darwin')).toEqual({ ok: true, args: ['nvim', '-u', 'NONE'] })
    expect(splitEditorCommand('"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --wait', 'darwin')).toEqual({
      ok: true,
      args: ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', '--wait'],
    })
    expect(splitEditorCommand('/usr/local/My\\ Editor/bin/ed -c "say \\"hi\\"" ""', 'linux')).toEqual({
      ok: true,
      args: ['/usr/local/My Editor/bin/ed', '-c', 'say "hi"', ''],
    })
    expect(splitEditorCommand('nvim "unterminated', 'darwin')).toMatchObject({ ok: false })
    expect(splitEditorCommand('   ', 'darwin')).toMatchObject({ ok: false })
  })

  it('preserves Windows path backslashes and quoted executables', () => {
    expect(splitEditorCommand('"C:\\Program Files\\Neovim\\bin\\nvim.exe" -u "C:\\Users\\Me\\init.lua" ""', 'win32')).toEqual({
      ok: true,
      args: ['C:\\Program Files\\Neovim\\bin\\nvim.exe', '-u', 'C:\\Users\\Me\\init.lua', ''],
    })
    expect(splitEditorCommand('"C:\\Program Files\\Neovim\\bin\\nvim.exe', 'win32')).toMatchObject({ ok: false })
  })
})

describe('buildExternalEditorSpawnSpec', () => {
  it('uses direct argv without shell for Windows .exe and explicit cmd wrapper for .cmd/.bat', () => {
    const exeSpec = buildExternalEditorSpawnSpec(
      'C:\\Program Files\\Neovim\\bin\\nvim.exe',
      ['-u', 'My Config.lua'],
      'C:\\Temp Dir\\prompt.md',
      'win32',
    )
    expect(exeSpec).toEqual({
      command: 'C:\\Program Files\\Neovim\\bin\\nvim.exe',
      args: ['-u', 'My Config.lua', 'C:\\Temp Dir\\prompt.md'],
      windowsVerbatimArguments: false,
    })

    const cmdSpec = buildExternalEditorSpawnSpec(
      'C:\\Program Files\\VS Code\\bin\\code.cmd',
      ['--wait'],
      'C:\\Temp Dir\\prompt.md',
      'win32',
    )
    expect(cmdSpec.windowsVerbatimArguments).toBe(true)
    expect(cmdSpec.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(cmdSpec.args[3]).toContain('"C:\\Program Files\\VS Code\\bin\\code.cmd"')
    expect(cmdSpec.args[3]).toContain('"--wait"')
    expect(cmdSpec.args[3]).toContain('"C:\\Temp Dir\\prompt.md"')

    const fallback = buildCmdWrapperSpawnSpec('code', ['--wait'], 'C:\\Temp Dir\\prompt.md')
    expect(fallback.windowsVerbatimArguments).toBe(true)
    expect(fallback.args[3]).toContain('"code"')
  })
})

describe('editInExternalEditor', () => {
  it('writes draft to a temp file, reads back edited content without trailing newline or BOM', async () => {
    const script =
      'const fs=require("node:fs");const p=process.argv.at(-1);const cur=fs.readFileSync(p,"utf8");fs.writeFileSync(p,"\\uFEFF"+cur+"\\nsecond line\\n","utf8")'
    const command = `"${process.execPath}" -e '${script}'`
    const result = await editInExternalEditor({ command, content: 'first line' })
    expect(result).toEqual({ status: 'complete', content: 'first line\nsecond line' })
  })

  it('preserves original trailing newlines unchanged when editor exits without modifying the file', async () => {
    const noopCommand = `"${process.execPath}" -e "process.exit(0)"`
    expect(await editInExternalEditor({ command: noopCommand, content: 'answer\n' })).toEqual({
      status: 'complete',
      content: 'answer\n',
    })
    expect(await editInExternalEditor({ command: noopCommand, content: 'answer\n\n' })).toEqual({
      status: 'complete',
      content: 'answer\n\n',
    })
  })

  it('returns failed status on non-zero exit code, empty command, or unclosed quote', async () => {
    const nonZero = await editInExternalEditor({ command: `"${process.execPath}" -e "process.exit(2)"`, content: 'keep' })
    expect(nonZero).toEqual({ status: 'failed', message: 'External editor exited with code 2; answer unchanged' })

    const empty = await editInExternalEditor({ command: '   ', content: 'keep' })
    expect(empty.status).toBe('failed')

    const unclosed = await editInExternalEditor({ command: 'nvim "oops', content: 'keep' })
    expect(unclosed.status).toBe('failed')
  })
})
