import { type AssistantMessage, createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { expect, it, vi } from 'vitest'
import { collectUserInput, createTurnOutput, userPrompt } from './turn'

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

it('多次 usage_update 只同步最新 totalTokens、费用与上下文窗口，不伪造 input', () => {
  const partial: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: 'acp-stdio',
    provider: 'acp',
    model: 'agy/gemini-4-neon',
    timestamp: Date.now(),
    stopReason: 'pending',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
  const onWindow = vi.fn()
  const turn = createTurnOutput(createAssistantMessageEventStream(), partial, onWindow)
  turn.update({ sessionUpdate: 'usage_update', used: 12000, size: 1048576 })
  turn.update({ sessionUpdate: 'usage_update', used: 25000, size: 1048576, cost: { amount: 0.08, currency: 'USD' } })

  expect(partial.usage.totalTokens).toBe(25000)
  expect(partial.usage.input).toBe(0)
  expect(partial.usage.cost.total).toBe(0.08)
  expect(onWindow).toHaveBeenLastCalledWith(1048576)
})
