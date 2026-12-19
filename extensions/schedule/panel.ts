/**
 * /schedule 交互管理面板与零记忆新建向导（TUI 组件）
 *
 * - 列表视图：查看全部任务、实时倒计时、展开详情与最近历史，支持快捷键暂停/恢复/试跑/删除/清理
 * - 新建向导：方向键选频率类型与常用预设；自定义输入（含 cron）实时在下方用人话翻译并预览未来 3 次触发时间
 */
import type { ExtensionCommandContext, Theme } from '@earendil-works/pi-coding-agent'
import { DynamicBorder } from '@earendil-works/pi-coding-agent'
import {
  type Component,
  Container,
  Input,
  Key,
  matchesKey,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  Text,
  truncateToWidth,
  type TUI,
} from '@earendil-works/pi-tui'
import { formatKeyHintsBar } from '../../lib/key-hints'
import { describeSchedule, formatCountdown, formatDateTime, parseScheduleSpec, previewJobRuns, previewNextRuns, splitPayloadTaskFile } from './parser'
import { formatJobReceipt, statusIcon } from './renderer'
import type { ScheduleEngine } from './scheduler'
import type { ScheduleConfig, ScheduledJob, ScheduleKind } from './types'

type WizardStep = 'category' | 'preset' | 'custom-schedule' | 'prompt' | 'name'
type WizardCategory = 'interval' | 'once' | 'calendar' | 'cron'

const CATEGORY_ITEMS: SelectItem[] = [
  { value: 'interval', label: 'Fixed interval', description: 'Repeat every N seconds / minutes / hours (e.g. 5m, 1h)' },
  { value: 'once', label: 'One-shot timer', description: 'Run once after a delay or at a clock time (+20m, at 18:00)' },
  { value: 'calendar', label: 'Daily / Weekdays / Weekly', description: 'Human calendar schedules (daily 09:00, weekdays 09:30)' },
  { value: 'cron', label: 'Custom Cron expression', description: '5/6-field cron with live human translation & preview' },
]

const PRESETS_BY_CATEGORY: Record<Exclude<WizardCategory, 'cron'>, SelectItem[]> = {
  interval: [
    { value: '5m', label: 'Every 5 minutes', description: '5m' },
    { value: '15m', label: 'Every 15 minutes', description: '15m' },
    { value: '30m', label: 'Every 30 minutes', description: '30m' },
    { value: '1h', label: 'Every hour', description: '1h' },
    { value: '__custom__', label: 'Custom interval…', description: 'e.g. 30s, 10m, 2h30m' },
  ],
  once: [
    { value: '+10m', label: 'In 10 minutes', description: '+10m' },
    { value: '+30m', label: 'In 30 minutes', description: '+30m' },
    { value: '+1h', label: 'In 1 hour', description: '+1h' },
    { value: 'at 18:00', label: 'Today / next at 18:00', description: 'at 18:00' },
    { value: 'tomorrow 09:00', label: 'Tomorrow at 09:00', description: 'tomorrow 09:00' },
    { value: '__custom__', label: 'Custom delay or time…', description: 'e.g. +45m, at 15:30, 2026-12-20T09:00' },
  ],
  calendar: [
    { value: 'hourly', label: 'Every hour on the hour', description: 'hourly' },
    { value: 'daily 09:00', label: 'Daily at 09:00', description: 'daily 09:00' },
    { value: 'weekdays 09:30', label: 'Weekdays at 09:30', description: 'weekdays 09:30' },
    { value: 'weekly mon 09:00', label: 'Weekly on Monday 09:00', description: 'weekly mon 09:00' },
    { value: 'monthly 1 09:00', label: 'Monthly on day 1 at 09:00', description: 'monthly 1 09:00' },
    { value: '__custom__', label: 'Custom calendar / cron…', description: 'e.g. weekly mon,wed 18:00' },
  ],
}

/** 弹出 /schedule 交互管理面板 */
export function openSchedulePanel(
  ctx: ExtensionCommandContext,
  engine: ScheduleEngine,
  config: ScheduleConfig,
  now: () => number = () => Date.now(),
): Promise<void> {
  return ctx.ui.custom<void>(
    (tui, theme, _kb, done) =>
      createSchedulePanelComponent(engine, config, tui, theme, done, {
        now,
        onCreated: (job) => {
          ctx.ui.notify(formatJobReceipt('Created', job, now()), 'info')
        },
      }),
    { blocked: { kind: 'question', message: 'Manage scheduled tasks' } },
  )
}

/** 构造面板组件（独立导出供单测验证渲染与按键流转） */
export function createSchedulePanelComponent(
  engine: ScheduleEngine,
  config: ScheduleConfig,
  tui: TUI,
  theme: Theme,
  done: () => void,
  options: SchedulePanelOptions = {},
): Component & { dispose(): void } {
  let mode: 'list' | 'wizard' = 'list'
  let expandedJobId: string | undefined
  let selectedJobId: string | undefined
  let notice: { text: string; tone: 'info' | 'error' } | undefined

  // 向导状态（保存原始时间文本，待最终创建那一刻才基于最新 now 解析起算）
  let wizardStep: WizardStep = 'category'
  let wizardCategory: WizardCategory = 'interval'
  let wizardScheduleRaw = ''
  let wizardPrompt = ''
  let wizardTaskFile: string | undefined

  let listWidget: SelectList | undefined
  let activeInput: Input | undefined
  let jobsCache: ScheduledJob[] = []

  const container = new Container()
  const topBorder = new DynamicBorder((s: string) => theme.fg('accent', s))
  const bottomBorder = new DynamicBorder((s: string) => theme.fg('accent', s))
  const selectListTheme: SelectListTheme = {
    selectedPrefix: (t) => theme.fg('accent', t),
    selectedText: (t) => theme.fg('accent', theme.bold(t)),
    description: (t) => theme.fg('dim', t),
    scrollInfo: (t) => theme.fg('dim', t),
    noMatch: (t) => theme.fg('dim', t),
  }

  const nowFn = options.now ?? (() => Date.now())

  const parseWizardSchedule = (raw: string, now: number) =>
    parseScheduleSpec(raw, {
      now,
      minIntervalMs: config.minIntervalMs,
      defaultTimezone: config.timezone,
      explicitKind: wizardExplicitKind(wizardCategory),
    })

  const wizardRuns = (spec: ScheduledJob['spec'], now: number) => {
    const deadline = spec.kind === 'once' || !config.defaultTtlMs ? Infinity : now + config.defaultTtlMs
    return previewNextRuns(spec, 3, now).filter((time) => time < deadline)
  }

  const renderNotice = () => {
    if (!notice) return
    const styled = notice.tone === 'error'
      ? theme.fg('error', ` ! ${notice.text}`)
      : theme.fg('accent', ` · ${notice.text}`)
    container.addChild(new Text(styled, 1, 0))
  }

  const rebuildListView = () => {
    container.clear()
    listWidget = undefined
    activeInput = undefined

    const now = nowFn()
    jobsCache = engine.listJobs({ includeInactive: true })
    const activeCount = jobsCache.filter((j) => j.status === 'active').length

    container.addChild(topBorder)
    container.addChild(
      new Text(
        `${theme.fg('accent', theme.bold(' Schedule'))} ${theme.fg('dim', `— ${activeCount} active / ${jobsCache.length} total`)}`,
        1,
        0,
      ),
    )

    if (jobsCache.length === 0) {
      container.addChild(new Text('', 0, 0))
      container.addChild(new Text(theme.fg('dim', '  No scheduled tasks yet.'), 1, 0))
      container.addChild(
        new Text(
          `${theme.fg('dim', '  Press ')}${theme.fg('accent', 'a')}${theme.fg('dim', ' to create one, or run ')}${theme.fg('accent', '/schedule 5m <task>')}`,
          1,
          0,
        ),
      )
      container.addChild(new Text('', 0, 0))
    }
    else {
      const items: SelectItem[] = jobsCache.map((job) => {
        const icon = statusIcon(job.status)
        const nextText = job.status === 'active' && job.nextRunAt !== null
          ? (job.nextRunAt <= now ? theme.fg('warning', 'due (waiting)') : formatCountdown(job.nextRunAt, now))
          : job.status
        const sched = describeSchedule(job.spec)
        return {
          value: job.id,
          label: `${icon} ${job.name}`,
          description: `${sched} · ${nextText} · ${job.runCount} runs · ${job.id}`,
        }
      })

      const list = new SelectList(items, Math.min(10, Math.max(4, items.length)), selectListTheme)
      if (selectedJobId) {
        const idx = items.findIndex((item) => item.value === selectedJobId)
        if (idx >= 0) list.setSelectedIndex(idx)
      }
      list.onSelect = (item) => {
        selectedJobId = item.value
        expandedJobId = expandedJobId === item.value ? undefined : item.value
        rebuild()
        tui.requestRender()
      }
      list.onCancel = () => done()
      listWidget = list
      container.addChild(list)

      const expandedJob = expandedJobId ? jobsCache.find((j) => j.id === expandedJobId) : undefined
      if (expandedJob) {
        addJobDetailSection(expandedJob, now)
      }
    }

    renderNotice()
    container.addChild(
      new Text(
        formatKeyHintsBar(theme, [
          ['↑↓', 'select'],
          ['a', 'add'],
          ['p', 'pause/resume'],
          ['r', 'run now'],
          ['d', 'delete'],
          ['C', 'cleanup'],
          ['⏎', 'details'],
          ['esc', 'close'],
        ]),
        1,
        0,
      ),
    )
    container.addChild(bottomBorder)
  }

  const addJobDetailSection = (job: ScheduledJob, now: number) => {
    const tz = job.spec.kind === 'cron' ? job.spec.timezone : undefined
    const upcoming = previewJobRuns(job, now)
      .map((ts) => formatDateTime(ts, { timezone: tz, compact: true }))

    container.addChild(new Text(theme.fg('dim', ' ────────────────────────────────────────'), 1, 0))
    container.addChild(new Text(`  ${theme.fg('accent', job.name)} ${theme.fg('dim', `(${job.id})`)}`, 1, 0))
    container.addChild(
      new Text(
        theme.fg('dim', `  rule: ${describeSchedule(job.spec)}${job.spec.kind === 'cron' ? ` [${job.spec.expression}]` : ''}`),
        1,
        0,
      ),
    )
    if (upcoming.length > 0) {
      container.addChild(new Text(theme.fg('dim', `  next: ${upcoming.join(' · ')}`), 1, 0))
    }
    if (job.taskFile) {
      container.addChild(new Text(theme.fg('dim', `  file: ${job.taskFile}`), 1, 0))
    }
    if (job.prompt) {
      const single = job.prompt.replace(/\s+/g, ' ')
      container.addChild(new Text(truncateToWidth(`  task: ${single}`, 100), 1, 0))
    }
    if (job.history.length > 0) {
      const recent = job.history.slice(-3).map((item) => `${formatDateTime(item.triggeredAt, { compact: true })} ${item.outcome}`).join(' · ')
      container.addChild(new Text(theme.fg('dim', `  runs: ${recent}`), 1, 0))
    }
  }

  const rebuildWizardView = () => {
    container.clear()
    listWidget = undefined
    activeInput = undefined

    const now = nowFn()
    container.addChild(topBorder)
    container.addChild(
      new Text(
        `${theme.fg('accent', theme.bold(' New Schedule'))} ${theme.fg('dim', `— step: ${wizardStepLabel(wizardStep)}`)}`,
        1,
        0,
      ),
    )

    if (wizardStep === 'category') {
      const list = new SelectList(CATEGORY_ITEMS, CATEGORY_ITEMS.length, selectListTheme)
      list.onSelect = (item) => {
        const nextCategory = item.value as WizardCategory
        if (nextCategory !== wizardCategory) {
          wizardScheduleRaw = ''
        }
        wizardCategory = nextCategory
        notice = undefined
        wizardStep = wizardCategory === 'cron' ? 'custom-schedule' : 'preset'
        rebuild()
        tui.requestRender()
      }
      list.onCancel = () => {
        mode = 'list'
        notice = undefined
        rebuild()
        tui.requestRender()
      }
      listWidget = list
      container.addChild(list)
      renderNotice()
      container.addChild(
        new Text(
          formatKeyHintsBar(theme, [['↑↓', 'choose type'], ['⏎', 'next'], ['esc', 'back']]),
          1,
          0,
        ),
      )
      container.addChild(bottomBorder)
      return
    }

    if (wizardStep === 'preset' && wizardCategory !== 'cron') {
      const items = PRESETS_BY_CATEGORY[wizardCategory]
      const list = new SelectList(items, items.length, selectListTheme)
      list.onSelect = (item) => {
        notice = undefined
        if (item.value === '__custom__') {
          wizardStep = 'custom-schedule'
          rebuild()
          tui.requestRender()
          return
        }
        const parsed = parseWizardSchedule(item.value, nowFn())
        if (!parsed.ok) {
          notice = { text: parsed.error, tone: 'error' }
          rebuild()
          tui.requestRender()
          return
        }
        wizardScheduleRaw = item.value
        wizardStep = 'prompt'
        rebuild()
        tui.requestRender()
      }
      list.onCancel = () => {
        wizardStep = 'category'
        notice = undefined
        rebuild()
        tui.requestRender()
      }
      listWidget = list
      container.addChild(list)
      renderNotice()
      container.addChild(
        new Text(
          formatKeyHintsBar(theme, [['↑↓', 'pick preset'], ['⏎', 'next'], ['esc', 'back']]),
          1,
          0,
        ),
      )
      container.addChild(bottomBorder)
      return
    }

    if (wizardStep === 'custom-schedule') {
      const placeholder = wizardCategory === 'cron'
        ? '30 9 * * 1-5'
        : wizardCategory === 'once'
        ? '15s  or  +20m  or  at 18:00  or  tomorrow 09:00'
        : wizardCategory === 'calendar'
        ? 'daily 09:00  or  weekdays 09:30  or  weekly mon,wed 18:00'
        : '5m  or  1h30m'

      const input = new Input({
        prompt: ' > ',
        placeholder,
        placeholderStyle: (t) => theme.fg('dim', t),
      })
      input.focused = true
      if (wizardScheduleRaw) input.setValue(wizardScheduleRaw)
      input.onSubmit = (val) => {
        const trimmed = val.trim()
        const parsed = parseWizardSchedule(trimmed, nowFn())
        if (!parsed.ok) {
          notice = { text: parsed.error, tone: 'error' }
          rebuildLivePreview(input)
          tui.requestRender()
          return
        }
        notice = undefined
        wizardScheduleRaw = trimmed
        wizardStep = 'prompt'
        rebuild()
        tui.requestRender()
      }
      input.onEscape = () => {
        notice = undefined
        wizardStep = wizardCategory === 'cron' ? 'category' : 'preset'
        rebuild()
        tui.requestRender()
      }
      activeInput = input
      rebuildLivePreview(input)
      return
    }

    if (wizardStep === 'prompt') {
      const preview = wizardScheduleRaw ? parseWizardSchedule(wizardScheduleRaw, now) : undefined
      if (preview?.ok) {
        container.addChild(new Text(theme.fg('accent', `  Schedule: ${describeSchedule(preview.spec)}`), 1, 0))
        const nexts = wizardRuns(preview.spec, now).map((ts) => formatDateTime(ts, { compact: true }))
        if (nexts.length > 0) {
          container.addChild(new Text(theme.fg('dim', `  Next: ${nexts.join(' · ')}`), 1, 0))
        }
      }
      container.addChild(new Text(theme.fg('dim', '  Enter task prompt (or @file:.pi/tasks.md to inspect a checklist file):'), 1, 0))

      const input = new Input({
        prompt: ' > ',
        placeholder: 'Check CI status and fix failures  |  @file:.pi/tasks.md',
        placeholderStyle: (t) => theme.fg('dim', t),
      })
      input.focused = true
      const prefill = wizardTaskFile ? `@file:${wizardTaskFile}${wizardPrompt ? ` ${wizardPrompt}` : ''}` : wizardPrompt
      if (prefill) input.setValue(prefill)
      input.onSubmit = (val) => {
        const { prompt, taskFile } = splitPayloadTaskFile(val)
        if (!prompt && !taskFile) {
          notice = { text: 'Enter a task prompt or @file:<path>.', tone: 'error' }
          rebuild()
          tui.requestRender()
          return
        }
        notice = undefined
        wizardPrompt = prompt
        wizardTaskFile = taskFile
        wizardStep = 'name'
        rebuild()
        tui.requestRender()
      }
      input.onEscape = () => {
        notice = undefined
        wizardStep = 'custom-schedule'
        rebuild()
        tui.requestRender()
      }
      activeInput = input
      container.addChild(input)
      renderNotice()
      container.addChild(
        new Text(
          formatKeyHintsBar(theme, [['⏎', 'next'], ['esc', 'back']]),
          1,
          0,
        ),
      )
      container.addChild(bottomBorder)
      return
    }

    if (wizardStep === 'name') {
      const preview = wizardScheduleRaw ? parseWizardSchedule(wizardScheduleRaw, now) : undefined
      if (preview?.ok) {
        container.addChild(new Text(theme.fg('accent', `  Schedule: ${describeSchedule(preview.spec)}`), 1, 0))
      }
      if (wizardTaskFile) container.addChild(new Text(theme.fg('dim', `  File: ${wizardTaskFile}`), 1, 0))
      if (wizardPrompt) container.addChild(new Text(truncateToWidth(`  Task: ${wizardPrompt}`, 96), 1, 0))

      const input = new Input({
        prompt: ' Name (optional): ',
        placeholder: 'Leave empty to auto-name',
        placeholderStyle: (t) => theme.fg('dim', t),
      })
      input.focused = true
      input.onSubmit = (val) => {
        if (!wizardScheduleRaw) return
        // 在真正提交创建的瞬间按当前 now 解析 schedule，保证相对延迟从创建完成那一刻起算
        const created = engine.createJob({
          name: val.trim() || undefined,
          kind: wizardExplicitKind(wizardCategory),
          schedule: wizardScheduleRaw,
          prompt: wizardPrompt,
          taskFile: wizardTaskFile,
        })
        if (!created.ok) {
          notice = { text: created.error, tone: 'error' }
          rebuild()
          tui.requestRender()
          return
        }
        options.onCreated?.(created.value)
        // 创建完成后直接关闭面板返回基础聊天页面
        done()
      }
      input.onEscape = () => {
        notice = undefined
        wizardStep = 'prompt'
        rebuild()
        tui.requestRender()
      }
      activeInput = input
      container.addChild(input)
      renderNotice()
      container.addChild(
        new Text(
          formatKeyHintsBar(theme, [['⏎', 'create'], ['esc', 'back']]),
          1,
          0,
        ),
      )
      container.addChild(bottomBorder)
    }
  }

  /** 自定义时间/cron 输入步骤：每次按键后实时刷新人话反译与未来 3 次触发时间预览 */
  const rebuildLivePreview = (input: Input) => {
    container.clear()
    container.addChild(topBorder)
    container.addChild(
      new Text(
        `${theme.fg('accent', theme.bold(' New Schedule'))} ${theme.fg('dim', '— custom schedule (live preview)')}`,
        1,
        0,
      ),
    )
    container.addChild(input)

    const raw = input.getValue().trim()
    if (!raw) {
      container.addChild(
        new Text(
          theme.fg('dim', '  Examples: 5m · +20m · at 18:00 · daily 09:00 · weekdays 09:30 · 30 9 * * 1-5'),
          1,
          0,
        ),
      )
    }
    else {
      const now = nowFn()
      const parsed = parseWizardSchedule(raw, now)
      if (parsed.ok) {
        const tz = parsed.spec.kind === 'cron' ? parsed.spec.timezone : undefined
        const nexts = wizardRuns(parsed.spec, now)
          .map((ts) => formatDateTime(ts, { timezone: tz, compact: true }))
        container.addChild(new Text(theme.fg('accent', `  ✓ ${describeSchedule(parsed.spec)}`), 1, 0))
        if (nexts.length > 0) {
          container.addChild(new Text(theme.fg('dim', `  Next: ${nexts.join(' · ')}`), 1, 0))
        }
      }
      else {
        container.addChild(new Text(theme.fg('error', `  ✕ ${parsed.error}`), 1, 0))
      }
    }

    renderNotice()
    container.addChild(
      new Text(
        formatKeyHintsBar(theme, [['⏎', 'next'], ['esc', 'back']]),
        1,
        0,
      ),
    )
    container.addChild(bottomBorder)
  }

  const rebuild = () => {
    if (mode === 'list') rebuildListView()
    else rebuildWizardView()
  }

  const currentSelectedJob = (): ScheduledJob | undefined => {
    const item = listWidget?.getSelectedItem()
    if (!item) return undefined
    selectedJobId = item.value
    return jobsCache.find((j) => j.id === item.value)
  }

  const handleListKey = (data: string) => {
    if (data === 'q' || matchesKey(data, Key.escape)) {
      done()
      return
    }
    if (data === 'a') {
      mode = 'wizard'
      wizardStep = 'category'
      wizardScheduleRaw = ''
      wizardPrompt = ''
      wizardTaskFile = undefined
      notice = undefined
      rebuild()
      tui.requestRender()
      return
    }
    if (data === 'C') {
      const count = engine.clearJobs(false)
      notice = { text: count > 0 ? `Cleaned up ${count} finished job(s).` : 'No finished jobs to clean up.', tone: 'info' }
      rebuild()
      tui.requestRender()
      return
    }

    const job = currentSelectedJob()
    if (job) {
      if (data === 'p' || data === ' ') {
        const res = job.status === 'active' ? engine.pauseJob(job.id) : engine.resumeJob(job.id)
        notice = res.ok
          ? { text: `${res.value.status === 'active' ? 'Resumed' : 'Paused'} "${res.value.name}"`, tone: 'info' }
          : { text: res.error, tone: 'error' }
        rebuild()
        tui.requestRender()
        return
      }
      if (data === 'r') {
        const res = engine.runNow(job.id)
        if (!res.ok) {
          notice = { text: res.error, tone: 'error' }
          rebuild()
          tui.requestRender()
          return
        }
        // 关闭面板以解除 uiBlocked，让调度器立刻执行本次手动唤醒
        done()
        return
      }
      if (data === 'd' || data === 'x') {
        const res = engine.deleteJob(job.id)
        if (res.ok) {
          if (expandedJobId === job.id) expandedJobId = undefined
          notice = { text: `Deleted "${res.value.name}"`, tone: 'info' }
        }
        else {
          notice = { text: res.error, tone: 'error' }
        }
        rebuild()
        tui.requestRender()
        return
      }
    }

    if (listWidget) {
      listWidget.handleInput(data)
      selectedJobId = listWidget.getSelectedItem()?.value
      tui.requestRender()
    }
  }

  const handleWizardKey = (data: string) => {
    if (activeInput) {
      activeInput.handleInput(data)
      if (mode === 'wizard' && wizardStep === 'custom-schedule' && activeInput) {
        notice = undefined
        rebuildLivePreview(activeInput)
      }
      tui.requestRender()
      return
    }

    if (listWidget) {
      listWidget.handleInput(data)
      tui.requestRender()
    }
  }

  rebuild()

  return {
    render: (width: number) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data: string) => {
      if (mode === 'list') handleListKey(data)
      else handleWizardKey(data)
    },
    dispose() {},
  }
}

function wizardExplicitKind(category: WizardCategory): ScheduleKind | undefined {
  if (category === 'interval') return 'interval'
  if (category === 'once') return 'once'
  if (category === 'cron') return 'cron'
  return undefined
}

function wizardStepLabel(step: WizardStep): string {
  switch (step) {
    case 'category':
      return '1/4 choose frequency type'
    case 'preset':
      return '2/4 choose preset'
    case 'custom-schedule':
      return '2/4 schedule expression'
    case 'prompt':
      return '3/4 task prompt'
    case 'name':
      return '4/4 label'
  }
}

/** 面板组件可选参数 */
export interface SchedulePanelOptions {
  /** 注入时钟函数（单测用） */
  now?: () => number
  /** 任务创建成功回调（关闭面板前触发，用于在聊天页弹出确认回执） */
  onCreated?: (job: ScheduledJob) => void
}
