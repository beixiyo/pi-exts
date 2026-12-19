import { describe, expect, it } from 'vitest'
import {
  computeNextRunAt,
  describeSchedule,
  formatCountdown,
  formatDateTime,
  formatDuration,
  parseCommandInput,
  parseDurationMs,
  parseScheduleSpec,
  previewNextRuns,
} from './parser'

// 固定基准时刻：2026-12-18 08:00:00（周五，本地时间）
const BASE_NOW = new Date(2026, 11, 18, 8, 0, 0, 0).getTime()

describe('时长解析与格式化', () => {
  it('解析单段与复合时长并拒绝非法输入', () => {
    expect(parseDurationMs('30s')).toBe(30_000)
    expect(parseDurationMs('5m')).toBe(300_000)
    expect(parseDurationMs('1h30m')).toBe(5_400_000)
    expect(parseDurationMs('2d12h')).toBe(2 * 86_400_000 + 12 * 3_600_000)

    expect(parseDurationMs('')).toBeUndefined()
    expect(parseDurationMs('0m')).toBeUndefined()
    expect(parseDurationMs('-5m')).toBeUndefined()
    expect(parseDurationMs('5x')).toBeUndefined()
    expect(parseDurationMs('5m extra')).toBeUndefined()
  })

  it('格式化时长与倒计时', () => {
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(300_000)).toBe('5m')
    expect(formatDuration(5_400_000)).toBe('1h30m')
    expect(formatCountdown(BASE_NOW - 1000, BASE_NOW)).toBe('due')
    expect(formatCountdown(BASE_NOW + 45_000, BASE_NOW)).toBe('in 45s')
    expect(formatCountdown(BASE_NOW + 300_000, BASE_NOW)).toBe('in 5m')

    const ts = new Date(2026, 11, 18, 9, 5, 27, 0).getTime()
    expect(formatDateTime(ts)).toBe('2026-12-18 09:05:27')
    expect(formatDateTime(ts, { compact: true })).toBe('12-18 (Fri) 09:05:27')
  })
})

describe('parseScheduleSpec 调度解析与 croner 校验', () => {
  it('解析固定间隔并校验上下限', () => {
    const ok = parseScheduleSpec('every 15m', { now: BASE_NOW, minIntervalMs: 10_000 })
    expect(ok).toEqual({
      ok: true,
      spec: { kind: 'interval', intervalMs: 15 * 60_000, raw: 'every 15m' },
    })

    const tooShort = parseScheduleSpec('5s', { now: BASE_NOW, minIntervalMs: 10_000 })
    expect(tooShort.ok).toBe(false)

    const tooLong = parseScheduleSpec('30d', { now: BASE_NOW, minIntervalMs: 10_000 })
    expect(tooLong.ok).toBe(false)
  })

  it('解析一次性相对延迟、时刻与 ISO 时间戳', () => {
    const rel = parseScheduleSpec('+20m', { now: BASE_NOW })
    expect(rel.ok).toBe(true)
    if (rel.ok) {
      expect(rel.spec).toEqual({ kind: 'once', runAt: BASE_NOW + 20 * 60_000, raw: '+20m' })
    }

    // 08:00 时指定 at 18:00 应落在当天 18:00
    const todayAt = parseScheduleSpec('at 18:00', { now: BASE_NOW })
    expect(todayAt.ok).toBe(true)
    if (todayAt.ok && todayAt.spec.kind === 'once') {
      expect(todayAt.spec.runAt).toBe(new Date(2026, 11, 18, 18, 0, 0, 0).getTime())
    }

    // 08:00 时指定 at 07:30 已过，应自动顺延至明天 07:30
    const nextDayAt = parseScheduleSpec('at 07:30', { now: BASE_NOW })
    expect(nextDayAt.ok).toBe(true)
    if (nextDayAt.ok && nextDayAt.spec.kind === 'once') {
      expect(nextDayAt.spec.runAt).toBe(new Date(2026, 11, 19, 7, 30, 0, 0).getTime())
    }

    // 显式 tomorrow 09:00 始终落在明天
    const tomorrow = parseScheduleSpec('tomorrow 09:00', { now: BASE_NOW })
    expect(tomorrow.ok).toBe(true)
    if (tomorrow.ok && tomorrow.spec.kind === 'once') {
      expect(tomorrow.spec.runAt).toBe(new Date(2026, 11, 19, 9, 0, 0, 0).getTime())
    }

    // 支持带秒的时钟时刻（at HH:MM:SS）
    const atWithSec = parseScheduleSpec('at 08:00:45', { now: BASE_NOW })
    expect(atWithSec.ok).toBe(true)
    if (atWithSec.ok && atWithSec.spec.kind === 'once') {
      expect(atWithSec.spec.runAt).toBe(new Date(2026, 11, 18, 8, 0, 45, 0).getTime())
    }

    // 过去的 ISO 时间被拒绝
    const pastIso = parseScheduleSpec('2026-12-18T07:00:00', { now: BASE_NOW })
    expect(pastIso.ok).toBe(false)
  })

  it('一次性裸时长同样拒绝零值、含零分段与日期越界', () => {
    for (const raw of ['0s', '1m0s', '100000000d', '+100000000d', 'in 100000000d']) {
      expect(parseScheduleSpec(raw, { now: BASE_NOW, explicitKind: 'once' }).ok).toBe(false)
    }
  })

  it('校验整组 cron 时隙，不只检查最先出现的两个时间', () => {
    const now = BASE_NOW - 1000
    expect(parseScheduleSpec('0,20,21 * * * * *', { now }).ok).toBe(false)
    expect(parseScheduleSpec('0,20,59 * * * * *', { now }).ok).toBe(false)
    expect(parseScheduleSpec('0,20,59 0 * * * *', { now }).ok).toBe(true)
    expect(parseScheduleSpec('0,59 0,59 0,23 * * *', { now }).ok).toBe(false)
    expect(parseScheduleSpec('0,59 0,59 0,23 * * 1', { now }).ok).toBe(true)
    expect(parseScheduleSpec('0,30,31 * * * *', { now, minIntervalMs: 120_000 }).ok).toBe(false)
  })

  it('将人类日历短语编译为标准 cron 并由 croner 计算未来多次触发', () => {
    const wd = parseScheduleSpec('weekdays 09:30', { now: BASE_NOW })
    expect(wd.ok).toBe(true)
    if (wd.ok) {
      expect(wd.spec).toMatchObject({ kind: 'cron', expression: '30 9 * * 1-5' })
      // 周五 08:00 之后的 3 次：周五 09:30、周一 09:30、周二 09:30
      const next3 = previewNextRuns(wd.spec, 3, BASE_NOW)
      expect(next3).toEqual([
        new Date(2026, 11, 18, 9, 30, 0, 0).getTime(),
        new Date(2026, 11, 21, 9, 30, 0, 0).getTime(),
        new Date(2026, 11, 22, 9, 30, 0, 0).getTime(),
      ])
      expect(describeSchedule(wd.spec).toLowerCase()).toContain('09:30')
    }

    const weekly = parseScheduleSpec('weekly mon,wed,fri 18:00', { now: BASE_NOW })
    expect(weekly.ok).toBe(true)
    if (weekly.ok) expect(weekly.spec).toMatchObject({ kind: 'cron', expression: '0 18 * * 1,3,5' })

    const monthly = parseScheduleSpec('monthly 1 09:00', { now: BASE_NOW })
    expect(monthly.ok).toBe(true)
    if (monthly.ok) expect(monthly.spec).toMatchObject({ kind: 'cron', expression: '0 9 1 * *' })

    const hourly = parseScheduleSpec('hourly :45', { now: BASE_NOW })
    expect(hourly.ok).toBe(true)
    if (hourly.ok) {
      expect(hourly.spec).toMatchObject({ kind: 'cron', expression: '45 * * * *' })
      expect(computeNextRunAt(hourly.spec, BASE_NOW)).toBe(new Date(2026, 11, 18, 8, 45, 0, 0).getTime())
    }

    // 日历短语支持精确到秒（自动编译为 6 位 cron）
    const dailySec = parseScheduleSpec('daily 09:30:15', { now: BASE_NOW })
    expect(dailySec.ok).toBe(true)
    if (dailySec.ok) {
      expect(dailySec.spec).toMatchObject({ kind: 'cron', expression: '15 30 9 * * *' })
      expect(computeNextRunAt(dailySec.spec, BASE_NOW)).toBe(new Date(2026, 11, 18, 9, 30, 15, 0).getTime())
    }
  })

  it('借助 croner 严格拦截畸形 token、不可能日期、高频秒级与非法时区', () => {
    expect(parseScheduleSpec('3* * * * *', { now: BASE_NOW }).ok).toBe(false)
    expect(parseScheduleSpec('0 9 * * SUN6', { now: BASE_NOW }).ok).toBe(false)
    expect(parseScheduleSpec('0 9 31 2 *', { now: BASE_NOW }).ok).toBe(false)
    expect(parseScheduleSpec('* * * * * *', { now: BASE_NOW, minIntervalMs: 10_000 }).ok).toBe(false)
    expect(parseScheduleSpec('0 9 * * *', { now: BASE_NOW, timezone: 'Mars/Olympus' }).ok).toBe(false)

    // 合法 6 位 cron 且间隔 >= 10s 应通过
    const ok6 = parseScheduleSpec('*/15 * * * * *', { now: BASE_NOW, minIntervalMs: 10_000 })
    expect(ok6.ok).toBe(true)

    // 合法 IANA 时区应通过并在描述中标注
    const okTz = parseScheduleSpec('0 9 * * 1-5', { now: BASE_NOW, timezone: 'Asia/Tokyo' })
    expect(okTz.ok).toBe(true)
    if (okTz.ok) expect(describeSchedule(okTz.spec)).toContain('Asia/Tokyo')
  })
})

describe('parseCommandInput 斜杠参数拆分与策略 A 兜底', () => {
  it('识别面板、管理子命令与快捷创建（含 @file 与 ::）', () => {
    expect(parseCommandInput('')).toEqual({ action: 'panel' })
    expect(parseCommandInput('list')).toEqual({ action: 'list', includeInactive: false })
    expect(parseCommandInput('list all')).toEqual({ action: 'list', includeInactive: true })
    expect(parseCommandInput('pause ab12')).toEqual({ action: 'pause', id: 'ab12' })
    expect(parseCommandInput('del ab12')).toEqual({ action: 'delete', id: 'ab12' })
    expect(parseCommandInput('widget on')).toEqual({ action: 'widget', mode: 'compact' })

    const quick = parseCommandInput('5m check CI status', { now: BASE_NOW })
    expect(quick.action).toBe('create')
    if (quick.action === 'create') {
      expect(quick.spec).toMatchObject({ kind: 'interval', intervalMs: 300_000 })
      expect(quick.prompt).toBe('check CI status')
    }

    const withFile = parseCommandInput('daily 09:00 @file:.pi/tasks.md prioritize bugs', { now: BASE_NOW })
    expect(withFile.action).toBe('create')
    if (withFile.action === 'create') {
      expect(withFile.spec).toMatchObject({ kind: 'cron', expression: '0 9 * * *' })
      expect(withFile.taskFile).toBe('.pi/tasks.md')
      expect(withFile.prompt).toBe('prioritize bugs')
    }

    const quotedCron = parseCommandInput('"*/15 9-18 * * 1-5" poll deploy', { now: BASE_NOW })
    expect(quotedCron.action).toBe('create')
    if (quotedCron.action === 'create') {
      expect(quotedCron.spec).toMatchObject({ kind: 'cron', expression: '*/15 9-18 * * 1-5' })
      expect(quotedCron.prompt).toBe('poll deploy')
    }

    const bareCron = parseCommandInput('*/5 * * * * check tests', { now: BASE_NOW })
    expect(bareCron.action).toBe('create')
    if (bareCron.action === 'create') {
      expect(bareCron.spec).toMatchObject({ kind: 'cron', expression: '*/5 * * * *' })
      expect(bareCron.prompt).toBe('check tests')
    }

    expect(parseCommandInput('*/15 * * * * * ping', { now: BASE_NOW })).toMatchObject({
      action: 'create',
      spec: { expression: '*/15 * * * * *' },
      prompt: 'ping',
    })
    expect(parseCommandInput('0 9 * * * :: 1 item', { now: BASE_NOW })).toMatchObject({
      action: 'create',
      spec: { expression: '0 9 * * *' },
      prompt: '1 item',
    })
    expect(parseCommandInput('* * * * * * ping').action).toBe('error')

    const sep = parseCommandInput('weekdays 09:30 :: review PRs', { now: BASE_NOW })
    expect(sep.action).toBe('create')
    if (sep.action === 'create') {
      expect(sep.prompt).toBe('review PRs')
    }
  })

  it('显式畸形快捷语法直接报错，纯自然语言走 fallback_nl', () => {
    expect(parseCommandInput('daily 25:99 broken', { now: BASE_NOW }).action).toBe('error')
    expect(parseCommandInput('"0 9 31 2 *" impossible', { now: BASE_NOW }).action).toBe('error')
    expect(parseCommandInput('1s too fast', { now: BASE_NOW, minIntervalMs: 10_000 }).action).toBe('error')

    const zhNl = parseCommandInput('每周五下午五点提醒我发周报', { now: BASE_NOW })
    expect(zhNl).toEqual({ action: 'fallback_nl', rawInput: '每周五下午五点提醒我发周报' })

    const enNl = parseCommandInput('remind me tomorrow afternoon to check PR #42', { now: BASE_NOW })
    expect(enNl).toEqual({ action: 'fallback_nl', rawInput: 'remind me tomorrow afternoon to check PR #42' })
  })
})
