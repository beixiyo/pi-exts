/**
 * schedule 扩展共享类型定义
 */

/** 调度周期类型 */
export type ScheduleKind = 'interval' | 'once' | 'cron'

/** 任务生命周期状态 */
export type JobStatus = 'active' | 'paused' | 'completed' | 'expired'

/** 单次触发结果 */
export type RunOutcome = 'completed' | 'dispatched' | 'aborted' | 'error'

/** 一次提交中变更的任务，不重写会话内未变化的历史任务 */
export interface JobChanges {
  upserts: ScheduledJob[]
  removedIds: string[]
}

/** 非规范自然语言在 /schedule 中的回退策略 */
export type NaturalLanguageFallback = 'agent' | 'error'

/** 输入框下方任务列表 widget 显示模式 */
export type ScheduleWidgetMode = 'off' | 'compact'

/** 已校验并归一化的调度规格（联合类型确保合法组合） */
export type ScheduleSpec =
  | {
    kind: 'interval'
    /** 固定触发间隔（毫秒） */
    intervalMs: number
    /** 原始调度文本（如 "5m"） */
    raw: string
  }
  | {
    kind: 'once'
    /** 一次性触发目标时间戳（epoch ms） */
    runAt: number
    /** 原始调度文本（如 "+20m"、"at 18:00"） */
    raw: string
  }
  | {
    kind: 'cron'
    /** 规范化的 5/6 位 cron 表达式（由 croner 校验） */
    expression: string
    /** 可选 IANA 时区，省略使用系统本地时区 */
    timezone?: string
    /** 原始调度文本（人类短语或原始 cron） */
    raw: string
  }

/** 单次定时执行的紧凑历史记录 */
export interface RunRecord {
  triggeredAt: number
  settledAt?: number
  outcome: RunOutcome
  note?: string
}

/** 定时任务实体 */
export interface ScheduledJob {
  /** 短唯一 ID（8 位十六进制，支持前缀匹配） */
  id: string
  /** 可读名称，缺省由 prompt/taskFile 自动生成 */
  name: string
  /** 调度规格 */
  spec: ScheduleSpec
  /** 唤醒 Agent 时执行的任务指令 */
  prompt: string
  /** 可选的任务清单文件路径（如 ".pi/tasks.md"），唤醒时引导 Agent 检查并执行其中任务 */
  taskFile?: string
  /** 当前状态 */
  status: JobStatus
  /** prompt 以 "/" 开头时是否展开扩展命令与 skill */
  expandCommands: boolean
  /** 创建时间戳（epoch ms） */
  createdAt: number
  /** 最近更新时间戳（epoch ms） */
  updatedAt: number
  /** 下次计划触发时间戳（epoch ms）；非 active 时为 null */
  nextRunAt: number | null
  /** 最近一次触发时间戳（epoch ms） */
  lastRunAt?: number
  /** 已触发总次数 */
  runCount: number
  /** 最大执行次数上限；达到后自动 completed */
  maxRuns?: number
  /** 自动过期截止时间戳（epoch ms）；超过后自动 expired */
  expiresAt?: number
  /** 连续失败次数（用于自动熔断） */
  consecutiveErrors: number
  /** 最近 N 次运行记录（新记录在末尾） */
  history: RunRecord[]
}

/** 唤醒自定义消息（schedule-trigger）的附加详情 */
export interface ScheduleTriggerDetails {
  jobId: string
  jobName: string
  scheduleLabel: string
  runNumber: number
  triggeredAt: number
  prompt: string
  taskFile?: string
  manual?: boolean
}

/** schedule 扩展完整配置 */
export interface ScheduleConfig {
  /**
   * 是否启用定时任务扩展
   * @default true
   */
  enabled: boolean
  /**
   * 注册的斜杠命令名；设为 false 禁用命令注册
   * @default 'schedule'
   */
  commandName: string | false
  /**
   * 注册给 Agent 的工具名；设为 false 禁用工具注册
   * @default 'schedule'
   */
  toolName: string | false
  /**
   * 同时存在的活跃任务数量上限（1..100）
   * @default 20
   */
  maxJobs: number
  /**
   * 最小允许触发间隔（毫秒，1000..3600000）
   * @default 10000
   */
  minIntervalMs: number
  /**
   * 循环任务默认自动过期时长（毫秒，0 表示不自动过期）
   * @default 604800000
   */
  defaultTtlMs: number
  /**
   * 内部调度检查周期（毫秒，500..10000）
   * @default 1000
   */
  tickMs: number
  /**
   * 输入框存在未发送草稿时是否顺延触发，避免打断打字
   * @default true
   */
  deferWhileTyping: boolean
  /**
   * 用户按 Esc 中断定时唤醒后，是否自动暂停该循环任务（默认 false，仅中止本次执行）
   * @default false
   */
  pauseOnAbort: boolean
  /**
   * 连续报错多少次后自动暂停该任务（0 表示不熔断）
   * @default 3
   */
  maxConsecutiveErrors: number
  /**
   * 是否允许在定时唤醒轮次内再新建循环任务（默认禁止，防止递归刷屏）
   * @default false
   */
  allowRecurringFromTrigger: boolean
  /**
   * prompt 以 "/" 开头时是否默认展开扩展命令与 skill
   * @default true
   */
  expandCommands: boolean
  /**
   * /schedule 收到非规范自然语言时的处理策略：'agent' 转交当前 Agent 翻译，'error' 直接提示格式错误
   * @default 'agent'
   */
  nlFallback: NaturalLanguageFallback
  /**
   * 输入框下方任务列表 widget 的默认显示模式
   * @default 'off'
   */
  widget: ScheduleWidgetMode
  /**
   * 是否通过 setStatus 向 footer/statusline 上报倒计时摘要
   * @default true
   */
  showStatus: boolean
  /**
   * 默认 IANA 时区（如 "Asia/Shanghai"）；空字符串表示使用系统本地时区
   * @default ''
   */
  timezone: string
}
