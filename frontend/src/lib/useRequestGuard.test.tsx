import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useRequestGuard } from './useRequestGuard'

describe('useRequestGuard', () => {
  it('只有最新的同类请求是当前的；不同类互不影响', () => {
    const { result } = renderHook(() => useRequestGuard())
    const g = result.current
    const a1 = g.begin('list')
    const b1 = g.begin('doc')
    const a2 = g.begin('list')
    expect(g.isCurrent('list', a1)).toBe(false)
    expect(g.isCurrent('list', a2)).toBe(true)
    expect(g.isCurrent('doc', b1)).toBe(true)
  })

  it('卸载后任何请求都不再是当前的', () => {
    const { result, unmount } = renderHook(() => useRequestGuard())
    const g = result.current
    const t = g.begin('paper')
    expect(g.isAlive()).toBe(true)
    unmount()
    expect(g.isAlive()).toBe(false)
    expect(g.isCurrent('paper', t)).toBe(false)
  })

  it('begin 取消同类的上一个请求；卸载时取消全部未完成请求（清理第 5 条）', () => {
    const { result, unmount } = renderHook(() => useRequestGuard())
    const g = result.current
    g.begin('list')
    const s1 = g.signal('list')
    g.begin('list')
    const s2 = g.signal('list')
    g.begin('doc')
    const d = g.signal('doc')
    expect(s1.aborted).toBe(true)
    expect(s2.aborted).toBe(false)
    unmount()
    expect(s2.aborted).toBe(true)
    expect(d.aborted).toBe(true)
  })

  it('卸载后才开始的请求拿到已取消的信号（复核建议改）', () => {
    const { result, unmount } = renderHook(() => useRequestGuard())
    const g = result.current
    unmount()
    g.begin('paper')
    expect(g.signal('paper').aborted).toBe(true)
  })

  it('跨渲染返回同一个对象（被放进回调依赖，不稳定会让首次加载 effect 无限重跑）', () => {
    const { result, rerender } = renderHook(() => useRequestGuard())
    const first = result.current
    rerender()
    rerender()
    expect(result.current).toBe(first)
  })
})
