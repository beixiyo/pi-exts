import { createRequire } from 'node:module'

const schema = createRequire(import.meta.url)('@agentclientprotocol/sdk/schema/v1/schema.json') as {
  $defs: { SessionUpdate: { oneOf: { properties?: { sessionUpdate?: { const?: string } } }[] } }
}
const knownUpdates = new Set(schema.$defs.SessionUpdate.oneOf.flatMap((variant) => {
  const kind = variant.properties?.sessionUpdate?.const
  return typeof kind === 'string' ? [kind] : []
}))

/** 是否为当前 ACP SDK 支持的标准会话更新类型 */
export function isKnownUpdateType(value: unknown): value is string {
  return typeof value === 'string' && knownUpdates.has(value)
}
