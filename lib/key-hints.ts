/**
 * 快捷键提示栏格式化工具：统一用主题 accent 高亮按键，dim 渲染动作说明与分隔符
 */
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { isFn } from './is'

/** 格式化单条快捷键提示（按键高亮、说明弱化，如 `a add` 中 `a` 用 accent 高亮） */
export function formatKeyHint(
  theme: Theme,
  key: string,
  label: string,
  options: KeyHintOptions = {},
): string {
  const keyColor = options.keyColor ?? 'accent'
  const labelColor = options.labelColor ?? 'dim'
  const coloredKey = theme.fg(keyColor, key)
  const styledKey = options.boldKey && isFn(theme.bold)
    ? theme.bold(coloredKey)
    : coloredKey
  return label ? `${styledKey}${theme.fg(labelColor, ` ${label}`)}` : styledKey
}

/** 格式化一整行由 ` · ` 分隔的快捷键提示栏 */
export function formatKeyHintsBar(
  theme: Theme,
  items: ReadonlyArray<readonly [key: string, label: string] | KeyHintItem>,
  options: KeyHintsBarOptions = {},
): string {
  const labelColor = options.labelColor ?? 'dim'
  const separator = theme.fg(labelColor, options.separator ?? ' · ')
  const prefix = options.prefix ?? ' '
  const parts = items.map((item) => {
    const [key, label] = 'key' in item ? [item.key, item.label] : item
    return formatKeyHint(theme, key, label, options)
  })
  return `${prefix}${parts.join(separator)}`
}

export interface KeyHintItem {
  key: string
  label: string
}

export interface KeyHintOptions {
  /**
   * 快捷键前景色 token
   * @default 'accent'
   */
  keyColor?: ThemeColor
  /**
   * 动作说明与分隔符前景色 token
   * @default 'dim'
   */
  labelColor?: ThemeColor
  /**
   * 是否对快捷键同时加粗
   * @default false
   */
  boldKey?: boolean
}

export interface KeyHintsBarOptions extends KeyHintOptions {
  /**
   * 条目之间的分隔符
   * @default ' · '
   */
  separator?: string
  /**
   * 行首前缀缩进
   * @default ' '
   */
  prefix?: string
}
