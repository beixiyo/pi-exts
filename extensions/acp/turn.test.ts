import { expect, it } from 'vitest'
import { collectUserInput, userPrompt } from './turn'

it('按顺序发送当前轮的多条用户输入，而不发送旧消息和注入内容', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }
  const input = collectUserInput([
    { role: 'user', content: 'old' },
    { role: 'assistant' },
    { role: 'user', content: 'first' },
    { role: 'custom', content: 'private extension context' },
    { role: 'system', content: 'private instructions' },
    { role: 'user', content: [{ type: 'text', text: 'second' }, image] },
  ])

  const blocks = input === null ? undefined : userPrompt(input, true)
  expect(blocks).toEqual([
    { type: 'text', text: 'first' },
    { type: 'text', text: '\n\n' },
    { type: 'text', text: 'second' },
    image,
  ])

  expect(blocks?.flatMap((block) => block.type === 'text' ? [block.text] : []).join('')).toBe('first\n\nsecond')
  expect(collectUserInput([{ role: 'assistant' }, { role: 'custom', content: 'trigger' }])).toBeNull()
})
