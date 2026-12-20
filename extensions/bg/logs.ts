import { truncateTail } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { appendFile, lstat, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import type { BgConfig } from './config'

const TAIL_BYTES = 48 * 1024
const LOG_NAME = /^([1-9]\d*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.log(?:\.next)?$/

/** 每次加载首次启动任务时清理一次。只处理本插件命名的普通文件，其他窗口仍在用的日志不动 */
export async function pruneLogs({ directory, ttlDays }: BgConfig) {
  const cutoff = Date.now() - ttlDays * 86_400_000
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = LOG_NAME.exec(entry.name)
    if (!match) continue
    const file = join(directory, entry.name)
    try {
      if ((await lstat(file)).mtimeMs >= cutoff) continue
      try {
        process.kill(Number(match[1]), 0)
      }
      catch (error) {
        // 无权限不代表进程已经退出
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') await unlink(file)
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/** 日志和命令都是外部文本，不能把其终端控制序列带入 Pi */
export function plainText(text: string) {
  return stripTerminalSequences(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\ufff9-\ufffb]/g, '')
}

async function readEnd(file: string, limit: number) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - limit)
    const data = Buffer.allocUnsafe(size - start)
    let read = 0
    while (read < data.length) {
      const { bytesRead } = await handle.read(data, read, data.length - read, start + read)
      if (!bytesRead) break
      read += bytesRead
    }
    // 从文件中间开始，跳过不完整的 UTF-8 首字符
    let offset = 0
    while (start && offset < read && (data[offset] & 0xc0) === 0x80) offset++
    return { data: data.subarray(offset, read), partial: start > 0 }
  }
  finally {
    await handle.close()
  }
}

/** stdout 和 stderr 共用一个有背压的写入队列，复制路径始终指向一份按时间顺序排列的普通文本文件 */
export class TaskLog {
  readonly file: string
  readonly stream: Writable
  private size = 0
  private total = 0
  private lastWriteAt?: number

  constructor({ directory, maxLogBytes }: BgConfig) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.file = join(directory, `${process.pid}-${randomUUID()}.log`)
    // 开始执行前先确认日志可写，避免命令已执行却无法追踪结果
    closeSync(openSync(this.file, 'wx', 0o600))
    this.stream = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        void this.append(chunk, maxLogBytes).then(() => done(), done)
      },
    })
  }

  /** 已经写完的总字节数，用来判断是否需要刷新详情 */
  get bytes() {
    return this.total
  }

  /** 最近一次实际写入日志的时间；尚未输出时为空 */
  get lastOutputAt() {
    return this.lastWriteAt
  }

  private async append(chunk: Buffer, limit: number) {
    if (this.size + chunk.length <= limit) {
      await appendFile(this.file, chunk, { mode: 0o600 })
      this.size += chunk.length
    }
    else {
      // 溢出时留下最近半份，避免每追加一行都重写整个文件。原子替换让并发读者看不到半份日志
      const keep = Math.max(0, Math.min(Math.floor(limit / 2), limit - chunk.length))
      const previous = keep ? (await readEnd(this.file, keep)).data : Buffer.alloc(0)
      const next = `${this.file}.next`
      const recent = chunk.subarray(-limit)
      await writeFile(next, [previous, recent], { flag: 'wx', mode: 0o600 })
      await rename(next, this.file)
      this.size = previous.length + recent.length
    }
    this.total += chunk.length
    this.lastWriteAt = Date.now()
  }

  /** 只读末尾的有限窗口；终端和模型使用相同的裁切方向与截断标记 */
  async tail(lines: number) {
    const { data, partial } = await readEnd(this.file, TAIL_BYTES)
    const clean = plainText(data.toString('utf8')).replace(/\n$/, '')
    const result = truncateTail(clean, { maxLines: lines, maxBytes: TAIL_BYTES })
    return { text: result.content, truncated: partial || result.truncated || this.total > this.size }
  }
}
