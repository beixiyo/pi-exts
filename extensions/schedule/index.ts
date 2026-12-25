/**
 * Schedule — 定时任务与周期唤醒扩展（/schedule + schedule 工具）
 *
 * - 双入口共享调度引擎：Agent 可调用 schedule 工具，用户可用 /schedule 快捷语法、弹窗向导或自然语言（策略 A 转交 Agent）
 * - 底层由 croner 负责 5/6 位 cron 校验、时区与 DST 计算，上层叠加人类短语（5m / +20m / at 18:00 / daily 09:00 / weekdays 09:30）
 * - 支持直接 prompt 唤醒与任务清单文件（taskFile / @file:.pi/tasks.md）巡检两种模式
 * - 严格门控：仅在 agent_settled 空闲、无排队消息、无阻塞弹窗（ui_prompt_start/end）与无输入草稿时唤醒
 * - 安全护栏：积压合并、任务上限、TTL/maxRuns 自动终止、Esc 中断与连续失败自动暂停、防递归新建循环任务
 * - 通过 ctx.ui.setStatus('schedule', ...) 与 statusline 无缝联动，可选开启输入框下方紧凑 widget
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { createScheduleCommand } from './command'
import { loadConfig } from './config'
import {
  formatStatusText,
  formatWidgetLines,
  NL_FALLBACK_MESSAGE_TYPE,
  renderNlFallbackMessage,
  renderTriggerMessage,
  type ScheduleDeferReason,
  TRIGGER_MESSAGE_TYPE,
} from './renderer'
import { ScheduleEngine, type SchedulerHost } from './scheduler'
import { acquireSessionLock, type SessionLock } from './session-lock'
import { loadSessionJobs, SESSION_CHANGE_TYPE } from './store'
import { createScheduleTool } from './tool'
import type { ScheduleConfig, ScheduleTriggerDetails, ScheduleWidgetMode } from './types'
import { isNum, isStr } from '../../lib/is'

const STATUS_KEY = 'schedule'
const WIDGET_KEY = 'schedule'
const STATUS_TONE_EVENT = 'statusline:status-tone'

export default function(pi: ExtensionAPI) {
  const config = loadConfig()
  if (!config.enabled) return

  registerScheduleExtension(pi, config)
}

/** 可注入配置与时钟的内部注册入口，供单元测试使用 */
export function registerScheduleExtension(
  pi: ExtensionAPI,
  config: ScheduleConfig,
  options: RegisterScheduleOptions = {},
) {
  const nowFn = options.now ?? (() => Date.now())

  let currentCtx: ExtensionContext | undefined
  let sessionLock: SessionLock | undefined
  let selectedProvider: string | undefined
  let uiBlocked = false
  let lastRunError: string | undefined
  let widgetMode: ScheduleWidgetMode = config.widget
  let lastStatusText: string | undefined
  let lastStatusTone: 'warning' | undefined
  let lastWidgetKey = ''
  let uiRefreshTimer: ReturnType<typeof setInterval> | undefined

  const isAcpModel = () => (selectedProvider ?? currentCtx?.model?.provider) === 'acp'

  const emitStatusTone = (tone: 'warning' | undefined) => {
    if (tone === lastStatusTone) return
    lastStatusTone = tone
    pi.events?.emit?.(STATUS_TONE_EVENT, { key: STATUS_KEY, tone })
  }

  const syncUi = () => {
    const ctx = currentCtx
    if (!ctx?.hasUI || ctx.mode !== 'tui') return

    const now = nowFn()
    const active = engine.listJobs({ includeInactive: false })
    const hasDue = active.some((job) => job.nextRunAt !== null && job.nextRunAt <= now)
    const deferReason: ScheduleDeferReason | undefined = hasDue
      ? (config.deferWhileTyping && host.isUserTyping() ? 'typing' : 'waiting')
      : undefined

    if (config.showStatus) {
      const nextStatus = formatStatusText(active, now, config.commandName, { deferReason })
      if (nextStatus !== lastStatusText) {
        lastStatusText = nextStatus
        ctx.ui.setStatus(STATUS_KEY, nextStatus)
      }
      emitStatusTone(nextStatus && hasDue ? 'warning' : undefined)
    }

    if (widgetMode === 'compact') {
      const lines = formatWidgetLines(active, now, ctx.ui.theme, 3, config.commandName, { deferReason })
      const key = lines ? lines.join('\n') : ''
      if (key !== lastWidgetKey) {
        lastWidgetKey = key
        ctx.ui.setWidget(WIDGET_KEY, lines, { placement: 'belowEditor' })
      }
    }
    else if (lastWidgetKey !== '') {
      lastWidgetKey = ''
      ctx.ui.setWidget(WIDGET_KEY, undefined)
    }
  }

  const stopUiRefreshTimer = () => {
    if (uiRefreshTimer) {
      clearInterval(uiRefreshTimer)
      uiRefreshTimer = undefined
    }
  }

  const host: SchedulerHost = {
    now: nowFn,
    isIdle: () => currentCtx?.isIdle() ?? false,
    hasPendingMessages: () => currentCtx?.hasPendingMessages() ?? false,
    isUiBlocked: () => uiBlocked,
    isUserTyping: () => {
      if (!currentCtx || currentCtx.mode !== 'tui') return false
      try {
        return currentCtx.ui.getEditorText().trim().length > 0
      }
      catch {
        return false
      }
    },
    persistSessionJobs: (changes) => {
      if (!currentCtx || !sessionLock?.isOwner()) {
        disableSchedule('Schedule is disabled because the session lock was lost. Reopen this session.')
        throw new Error('Session lock lost')
      }
      pi.appendEntry(SESSION_CHANGE_TYPE, { sessionId: currentCtx.sessionManager.getSessionId(), ...changes })
    },
    triggerMode: () => isAcpModel() ? 'user' : 'custom',
    dispatchTrigger: (content, details, mode) => {
      if (mode === 'command') {
        // 与 Pi 的命令分发一致：扩展命令先于模板与 skill 处理，可能永远没有 agent_settled
        const name = content.slice(1).split(' ', 1)[0]
        const extensionCommand = pi.getCommands().some((command) => command.name === name && command.source === 'extension')
        pi.sendUserMessage(content, { expandPromptTemplates: true })
        if (extensionCommand) return 'dispatched'
      }
      else if (mode === 'user') {
        // ACP 后端通过 collectUserInput 仅发送 role === 'user' 的消息，忽略 custom 消息
        pi.sendUserMessage(content, { expandPromptTemplates: false })
      }
      else {
        pi.sendMessage<ScheduleTriggerDetails>(
          {
            customType: TRIGGER_MESSAGE_TYPE,
            content,
            display: true,
            details,
          },
          { triggerTurn: true },
        )
      }
    },
    notify: (message, type = 'info') => {
      if (currentCtx?.hasUI) currentCtx.ui.notify(message, type)
    },
    onStateChange: () => {
      syncUi()
    },
  }

  const engine = new ScheduleEngine(config, host)

  const stopSchedule = (reason?: string) => {
    stopUiRefreshTimer()
    engine.dispose(reason)
    const lock = sessionLock
    sessionLock = undefined
    try {
      lock?.release()
    }
    catch (error) {
      host.notify(`Could not release schedule lock: ${error instanceof Error ? error.message : String(error)}`, 'warning')
    }
  }

  const disableSchedule = (reason: string) => {
    stopSchedule(reason)
    syncUi()
    host.notify(reason, 'warning')
    if (config.toolName) {
      const active = pi.getActiveTools()
      if (active.includes(config.toolName)) pi.setActiveTools(active.filter((name) => name !== config.toolName))
    }
  }

  pi.registerMessageRenderer<ScheduleTriggerDetails>(TRIGGER_MESSAGE_TYPE, renderTriggerMessage)
  pi.registerMessageRenderer<{ rawInput?: string }>(NL_FALLBACK_MESSAGE_TYPE, renderNlFallbackMessage)

  if (config.toolName !== false) {
    pi.registerTool(createScheduleTool(config.toolName, engine))
  }

  if (config.commandName !== false) {
    pi.registerCommand(
      config.commandName,
      createScheduleCommand(engine, config, {
        now: nowFn,
        isAcpModel,
        setWidgetMode: (mode) => {
          widgetMode = mode === 'toggle'
            ? (widgetMode === 'compact' ? 'off' : 'compact')
            : mode
          syncUi()
          return widgetMode
        },
        sendNlFallback: (content, rawInput, isBusy) => {
          pi.sendMessage(
            {
              customType: NL_FALLBACK_MESSAGE_TYPE,
              content,
              display: true,
              details: { rawInput },
            },
            isBusy
              ? { triggerTurn: true, deliverAs: 'followUp' }
              : { triggerTurn: true },
          )
        },
      }),
    )
  }

  pi.on('session_start', async (event, ctx) => {
    currentCtx = ctx
    selectedProvider = undefined
    uiBlocked = false
    lastRunError = undefined
    lastStatusText = undefined
    lastStatusTone = undefined
    lastWidgetKey = ''
    const interactiveMode = ctx.mode !== 'print' && ctx.mode !== 'json'
    try {
      const lock = acquireSessionLock(ctx.sessionManager, event.reason)
      if (!lock) {
        disableSchedule('Schedule is disabled in this window. Reopen this session after the other Pi window closes.')
        return
      }
      sessionLock = lock
      const jobs = await loadSessionJobs(ctx.sessionManager)
      if (sessionLock !== lock) return
      engine.start(jobs, { automatic: interactiveMode, enableTimer: options.enableTimer })
      if (engine.disabledReason) return
    }
    catch (error) {
      if (currentCtx === ctx) {
        disableSchedule(`Schedule is disabled: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }

    // 倒计时文本随时间推进：仅在 TUI 下定时重绘，避免 RPC 模式下每秒空发 setStatus
    if (ctx.hasUI && ctx.mode === 'tui' && options.enableTimer !== false) {
      uiRefreshTimer = setInterval(() => {
        syncUi()
      }, 1000)
      uiRefreshTimer.unref?.()
    }
  })

  pi.on('session_tree', (_event, ctx) => {
    currentCtx = ctx
    selectedProvider = undefined
  })

  pi.on('model_select', (event) => {
    selectedProvider = event.model.provider
  })

  pi.on('session_shutdown', (_event, ctx) => {
    stopSchedule()
    emitStatusTone(undefined)
    if (ctx.hasUI && ctx.mode === 'tui') {
      ctx.ui.setStatus(STATUS_KEY, undefined)
      ctx.ui.setWidget(WIDGET_KEY, undefined)
    }
    currentCtx = undefined
    selectedProvider = undefined
    uiBlocked = false
    lastRunError = undefined
    lastStatusText = undefined
    lastStatusTone = undefined
    lastWidgetKey = ''
  })

  pi.on('ui_prompt_start', () => {
    uiBlocked = true
  })

  pi.on('ui_prompt_end', () => {
    uiBlocked = false
    engine.tick()
  })

  pi.on('before_agent_start', (event) => {
    if (event.messageType === 'user') return engine.onAgentRunStart('user')
    if (event.message.customType !== TRIGGER_MESSAGE_TYPE) return
    const details = event.message.details as Partial<ScheduleTriggerDetails> | undefined
    if (!isStr(details?.jobId) || !isNum(details.runNumber)) return
    engine.onAgentRunStart({ jobId: details.jobId, runNumber: details.runNumber })
  })

  pi.on('agent_start', () => {
    lastRunError = undefined
  })

  pi.on('agent_end', (event) => {
    const last = event.messages[event.messages.length - 1]
    if (last && last.role === 'assistant' && last.stopReason === 'error') {
      lastRunError = last.errorMessage || 'Assistant run failed'
    }
  })

  pi.on('agent_settled', (event) => {
    const errorMessage = lastRunError
    lastRunError = undefined
    engine.onAgentSettled({ aborted: event.aborted, errorMessage })
  })

  return { engine, syncUi }
}

/** registerScheduleExtension 可选注入参数（测试使用） */
export interface RegisterScheduleOptions {
  now?: () => number
  enableTimer?: boolean
}
