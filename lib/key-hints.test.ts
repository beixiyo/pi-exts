import type { Theme } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { formatKeyHint, formatKeyHintsBar } from './key-hints'

const taggedTheme = {
  fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bold: (text: string) => `<b>${text}</b>`,
} as Theme

describe('key-hints 快捷键提示格式化', () => {
  it('默认用 accent 高亮按键、dim 渲染动作说明与分隔符', () => {
    expect(formatKeyHint(taggedTheme, 'a', 'add')).toBe('<accent>a</accent><dim> add</dim>')
    expect(formatKeyHintsBar(taggedTheme, [['a', 'add'], ['p', 'pause']])).toBe(
      ' <accent>a</accent><dim> add</dim><dim> · </dim><accent>p</accent><dim> pause</dim>',
    )
  })

  it('支持自定义对象条目、加粗按键与自定义前缀', () => {
    expect(
      formatKeyHintsBar(
        taggedTheme,
        [{ key: 'Tab', label: 'mode' }, { key: 'esc', label: 'close' }],
        { boldKey: true, prefix: '' },
      ),
    ).toBe('<b><accent>Tab</accent></b><dim> mode</dim><dim> · </dim><b><accent>esc</accent></b><dim> close</dim>')
  })
})
