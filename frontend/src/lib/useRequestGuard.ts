import { useCallback, useEffect, useMemo, useRef } from 'react'

/**
 * 防止过期写入：组件卸载后、或有更新的同类请求发出后，旧请求的结果不再写 state / 触发导航。
 * 同时负责取消：begin 会 abort 同类的上一个请求，卸载时 abort 全部未完成请求。
 *   const guard = useRequestGuard()
 *   const ticket = guard.begin('paper')       // 每发一次请求取一张票
 *   const data = await api.getPaper(id, { signal: guard.signal('paper') })
 *   if (!guard.isCurrent('paper', ticket)) return
 */
export function useRequestGuard() {
  const alive = useRef(true)
  const seq = useRef(new Map<string, number>())
  const controllers = useRef(new Map<string, AbortController>())

  useEffect(() => {
    alive.current = true
    const ctrls = controllers.current
    return () => {
      alive.current = false
      for (const c of ctrls.values()) c.abort()
      ctrls.clear()
    }
  }, [])

  const begin = useCallback((key: string) => {
    const n = (seq.current.get(key) ?? 0) + 1
    seq.current.set(key, n)
    controllers.current.get(key)?.abort()
    if (alive.current) controllers.current.set(key, new AbortController())
    return n
  }, [])

  /** 当前这类请求的取消信号（begin 之后取） */
  const signal = useCallback((key: string): AbortSignal => {
    // 卸载后才开始的请求一开始就取消，不会漏到卸载清理之外
    if (!alive.current) return AbortSignal.abort()
    let c = controllers.current.get(key)
    if (!c) {
      c = new AbortController()
      controllers.current.set(key, c)
    }
    return c.signal
  }, [])

  const isCurrent = useCallback((key: string, ticket: number) => alive.current && seq.current.get(key) === ticket, [])
  const isAlive = useCallback(() => alive.current, [])

  // 必须返回同一个对象：调用方会把 guard 放进 useCallback/useEffect 依赖，
  // 每次渲染换新对象会让“首次加载” effect 在每次写 state 后重跑，形成请求风暴。
  return useMemo(() => ({ begin, signal, isCurrent, isAlive }), [begin, signal, isCurrent, isAlive])
}
