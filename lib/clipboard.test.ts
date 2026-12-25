import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText, needsRemoteClipboard } from './clipboard'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('needsRemoteClipboard', () => {
  it('识别远程会话、显式 OSC 52、无头 Linux 与 WSL Windows Terminal', () => {
    expect(needsRemoteClipboard({}, 'darwin')).toBe(false)
    expect(needsRemoteClipboard({ SSH_CONNECTION: '1 2 3 4' }, 'darwin')).toBe(true)
    expect(needsRemoteClipboard({ PI_CLIPBOARD_OSC52: '1' }, 'darwin')).toBe(true)
    expect(needsRemoteClipboard({}, 'linux')).toBe(true)
    expect(needsRemoteClipboard({ DISPLAY: ':0' }, 'linux')).toBe(false)
    expect(needsRemoteClipboard({ DISPLAY: ':0', WT_SESSION: '1', WSL_DISTRO_NAME: 'Ubuntu' }, 'linux')).toBe(true)
  })
})

describe('copyText 协议通道保护', () => {
  it('禁止远程复制时在 SSH 环境下直接拒绝，不向 stdout 写入 OSC 52', async () => {
    vi.stubEnv('SSH_CONNECTION', '10.0.0.1 12345 10.0.0.2 22')
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await expect(copyText('secret', { allowRemote: false })).rejects.toThrow('remote copy requires a TTY')
    expect(writeSpy).not.toHaveBeenCalled()
  })
})
