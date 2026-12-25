import { createRequire } from 'node:module'
import { isStr } from '../../lib/is'

const schema = createRequire(import.meta.url)('@agentclientprotocol/sdk/schema/v1/schema.json') as {
  $defs: { SessionUpdate: { oneOf: { properties?: { sessionUpdate?: { const?: string } } }[] } }
}
const knownUpdates = new Set(schema.$defs.SessionUpdate.oneOf.flatMap((variant) => {
  const kind = variant.properties?.sessionUpdate?.const
  return isStr(kind) ? [kind] : []
}))

/** 是否为当前 ACP SDK 支持的标准会话更新类型 */
export function isKnownUpdateType(value: unknown): value is string {
  return isStr(value) && knownUpdates.has(value)
}
