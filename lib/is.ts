/**
 * 判断是否能强转成数字
 * @param value 待判断的字符串或数字
 * @param enableParseFloat 是否使用 `Number.parseFloat`，为 `true` 时会把 `'10px'` 等带数字前缀的字符串也视为数字
 * @default false
 */
export function isPureNum(value: string | number, enableParseFloat = false): boolean {
  const num = enableParseFloat
    ? Number.parseFloat(`${value}`)
    : Number(value)

  return typeof num === 'number' && !Number.isNaN(num)
}

/** 判断值是否为字符串 */
export const isStr = (value: unknown): value is string => typeof value === 'string'

/** 判断值是否为数字（包含 `NaN` 与 `Infinity`） */
export const isNum = (value: unknown): value is number => typeof value === 'number'

/** 判断值是否为布尔值 */
export const isBool = (value: unknown): value is boolean => typeof value === 'boolean'

/** 判断值是否为函数 */
export const isFn = (value: unknown): value is Function => typeof value === 'function'

/**
 * 判断值是否为非 `null` 对象（`typeof value === 'object' && value !== null`）
 *
 * 包含普通对象、数组、日期、集合及类实例；若仅需普通键值对象，请使用 {@link isRecord}
 */
export const isObj = (value: unknown): value is object => typeof value === 'object' && value !== null

/** 判断值是否为数组 */
export const isArr = <T = unknown>(value: unknown): value is T[] => Array.isArray(value)

/**
 * 判断值是否为普通记录对象
 *
 * 数组、日期、集合和自定义类实例都不属于记录对象；无原型对象会被视为有效记录
 * @param value 待检测的值
 * @returns 值是可用字符串键访问的普通对象
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!isObj(value) || isArr(value)) return false

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** 若值为普通记录对象则原样返回，否则返回 `undefined` */
export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined

/**
 * 判断值是否具有可调用的 `then`，支持原生 Promise、跨上下文 Promise 及对象/函数形式的 thenable
 */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (isObj(value) || isFn(value))
    && 'then' in value
    && isFn(value.then)
}

/** 判断两个值是否同值相等（`Object.is`） */
export const isSame = (a: unknown, b: unknown): boolean => Object.is(a, b)
