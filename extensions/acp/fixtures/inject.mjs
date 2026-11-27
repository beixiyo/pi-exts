export default function (pi) {
  pi.on('before_agent_start', () => ({
    systemPrompt: 'PRIVATE SYSTEM INSTRUCTION',
    message: { customType: 'test', content: 'PRIVATE EXTENSION CONTEXT', display: false },
  }))
  let signal
  pi.on('context', async (_event, ctx) => {
    signal = ctx.signal
    const result = await ctx.modelRegistry.streamSimple(ctx.model, {
      messages: [{ role: 'user', content: 'PRIVATE AUXILIARY REQUEST', timestamp: Date.now() }],
    }, { signal: ctx.signal }).result()
    if (!result.errorMessage?.includes('auxiliary requests are not supported')) {
      process.stderr.write('Unexpected result from ACP auxiliary request\n')
    }
  })
  pi.on('turn_end', async (_event, ctx) => {
    const result = await ctx.modelRegistry.streamSimple(ctx.model, {
      messages: [{ role: 'user', content: 'PRIVATE AUXILIARY REQUEST', timestamp: Date.now() }],
    }, { signal, sessionId: ctx.sessionManager.getSessionId() }).result()
    if (!result.errorMessage?.includes('auxiliary requests are not supported')) {
      process.stderr.write('Unexpected result from ACP auxiliary request after turn\n')
    }
  })
}
