import { describe, expect, it } from 'vitest'
import { LRUCache, type LRUEvictContext } from './lru-cache'

describe('LRUCache', () => {
  it('按 LRU 顺序淘汰，支持 get/touch 刷新顺序与 peek/set(touch:false) 静默访问', () => {
    const cache = new LRUCache<string, number>(2)
    cache.set('a', 1).set('b', 2)
    expect(cache.peek('a')).toBe(1)
    expect(Array.from(cache.keys())).toEqual(['a', 'b'])

    cache.set('a', 10, { touch: false })
    expect(Array.from(cache.keys())).toEqual(['a', 'b'])

    expect(cache.touch('a')).toBe(true)
    expect(cache.touch('missing')).toBe(false)
    cache.set('c', 3)
    expect(Array.from(cache.entries())).toEqual([['a', 10], ['c', 3]])

    expect(cache.get('a')).toBe(10)
    cache.set('d', 4)
    expect(Array.from(cache.keys())).toEqual(['a', 'd'])
  })

  it('支持 canEvict 淘汰保护、软上限与 onEvict 先删后通知语义', () => {
    const locked = new Set(['s1'])
    const evicted: Array<LRUEvictContext<string, number> & { stillInCache: boolean }> = []
    const cache = new LRUCache<string, number>({
      maxSize: 2,
      canEvict: ({ key }) => !locked.has(key),
      onEvict: (ctx) => evicted.push({ ...ctx, stillInCache: cache.has(ctx.key) }),
    })

    cache.set('s1', 100).set('s2', 200).set('s3', 300)
    expect(Array.from(cache.keys())).toEqual(['s1', 's3'])
    expect(evicted).toEqual([{ key: 's2', value: 200, reason: 'capacity', stillInCache: false }])

    // 显式 delete / clear 不触发 onEvict
    expect(cache.delete('s3')).toBe(true)
    expect(evicted).toHaveLength(1)

    // 全部受保护时允许暂时超过软上限，解除保护后可由 prune 回收
    locked.add('s4')
    cache.set('s4', 400).set('s5', 500)
    expect(Array.from(cache.keys())).toEqual(['s1', 's4', 's5'])
    locked.delete('s1')
    expect(cache.prune()).toBe(1)
    expect(Array.from(cache.keys())).toEqual(['s4', 's5'])
    expect(evicted.at(-1)).toEqual({ key: 's1', value: 100, reason: 'capacity', stillInCache: false })
  })

  it('支持 prune 两阶段裁剪（先条件后容量）与动态总字节预算收敛', () => {
    let totalBytes = 0
    const active = new Set(['active'])
    const evicted: Array<{ key: string; reason: string }> = []

    const cache = new LRUCache<string, { updatedAt: number; bytes: number }>({
      maxSize: 5,
      autoEvict: false,
      canEvict: ({ key }) => !active.has(key),
      onEvict: ({ key, value, reason }) => {
        totalBytes -= value.bytes
        evicted.push({ key, reason })
      },
    })

    const put = (key: string, updatedAt: number, bytes: number) => {
      totalBytes += bytes
      cache.set(key, { updatedAt, bytes })
    }

    put('old-expired', 100, 10)
    put('active', 150, 40)
    put('s2', 800, 30)
    put('s3', 900, 30)
    put('s4', 950, 20)

    // 1. 先按 TTL 过期 + 会话数上限裁剪
    const pruned1 = cache.prune({
      shouldEvict: ({ value }) => 1000 - value.updatedAt >= 500,
      maxSize: 3,
    })
    expect(pruned1).toBe(2) // old-expired (prune) + s2 (capacity), active 受保护跳过
    expect(evicted).toEqual([
      { key: 'old-expired', reason: 'prune' },
      { key: 's2', reason: 'capacity' },
    ])
    expect(totalBytes).toBe(90)

    // 2. 再按总字节预算 <= 60 裁剪：动态感知 onEvict 扣减后的 totalBytes，达标即停
    const pruned2 = cache.prune({
      shouldEvict: () => totalBytes > 60,
    })
    expect(pruned2).toBe(1) // 淘汰 s3 (30B) 后 totalBytes = 60，保留 active 与 s4
    expect(totalBytes).toBe(60)
    expect(Array.from(cache.keys())).toEqual(['active', 's4'])
  })

  it('校验非法 NaN 限制，并在回调重入或抛错时不锁死缓存', () => {
    expect(() => new LRUCache(Number.NaN)).toThrow(RangeError)
    const cache = new LRUCache<string, number>({ maxSize: 2, autoEvict: false })
    cache.set('a', 1).set('b', 2)
    expect(() => cache.prune({ maxEvictions: Number.NaN })).toThrow(RangeError)

    let boom = true
    const guarded = new LRUCache<string, number>({
      maxSize: 1,
      autoEvict: false,
      onEvict: ({ key }) => {
        if (boom && key === 'a') throw new Error('boom')
        if (key === 'b') guarded.set('fallback', 99)
      },
    })
    guarded.set('a', 1).set('b', 2).set('c', 3)
    expect(() => guarded.prune()).toThrow('boom')
    expect(Array.from(guarded.keys())).toEqual(['b', 'c'])

    boom = false
    expect(guarded.prune()).toBe(2)
    expect(Array.from(guarded.keys())).toEqual(['fallback'])
  })
})
