/**
 * 本机服务连接状态（规格 §6.2「浏览器离线 / 后端不可达」）。
 *
 * 状态来源三处，任一报告断开即显示顶部提示「与本机服务断开，正在重连」：
 *  1. HTTP 层：fetch 本身失败（连不上，不是 4xx/5xx）→ markConnectionLost；任何 HTTP 响应 → markConnectionOk；
 *  2. 浏览器 online / offline 事件；
 *  3. 监视器对 /api/health 的定期探测（断开后加密，连上即恢复）。
 * 已加载的原文、原图不受影响；恢复后订阅者可刷新数据。
 */

export type ConnectionState = 'online' | 'lost'

let state: ConnectionState = 'online'
const listeners = new Set<() => void>()

export function getConnectionState(): ConnectionState {
  return state
}

export function subscribeConnection(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function set(next: ConnectionState) {
  if (state === next) return
  state = next
  for (const fn of [...listeners]) fn()
}

export function markConnectionLost(): void {
  set('lost')
}

export function markConnectionOk(): void {
  set('online')
}

/** 仅测试使用 */
export function resetConnectionState(): void {
  state = 'online'
  listeners.clear()
}

export interface ConnectionMonitorOptions {
  fetchImpl?: typeof fetch
  healthUrl?: string
  /** 连接正常时的探测间隔 */
  idleMs?: number
  /** 断开后的探测间隔 */
  retryMs?: number
  timeoutMs?: number
  /** 从断开恢复到连接时调用（刷新书架、重取失败的论文等） */
  onRecovered?: () => void
}

/**
 * 启动连接监视器，返回停止函数。仅用于真实后端（http）；mock 模式不需要。
 * 页面不可见时不探测，重新可见时立即探测一次。
 */
export function startConnectionMonitor(opts: ConnectionMonitorOptions = {}): () => void {
  const fetchImpl = opts.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined)
  if (!fetchImpl || typeof window === 'undefined') return () => {}
  const url = opts.healthUrl ?? '/api/health'
  const idleMs = opts.idleMs ?? 10_000
  const retryMs = opts.retryMs ?? 2_000
  const timeoutMs = opts.timeoutMs ?? 4_000
  let stopped = false
  let timer: number | undefined
  let inflight = false

  const schedule = () => {
    if (stopped) return
    window.clearTimeout(timer)
    timer = window.setTimeout(() => void ping(), state === 'lost' ? retryMs : idleMs)
  }

  const ping = async () => {
    if (stopped || inflight) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && state === 'online') {
      schedule()
      return
    }
    inflight = true
    const ctrl = new AbortController()
    const guard = window.setTimeout(() => ctrl.abort(), timeoutMs)
    const wasLost = state === 'lost'
    try {
      await fetchImpl(url, { cache: 'no-store', signal: ctrl.signal, headers: { Accept: 'application/json' } })
      if (stopped) return
      // 只要服务进程在应答就算连上；不健康时的具体错误由各请求自己的错误态承担
      markConnectionOk()
      if (wasLost) opts.onRecovered?.()
    } catch {
      if (!stopped) markConnectionLost()
    } finally {
      window.clearTimeout(guard)
      inflight = false
      schedule()
    }
  }

  const onOffline = () => markConnectionLost()
  const onOnline = () => void ping()
  const onVisible = () => {
    if (document.visibilityState === 'visible') void ping()
  }
  window.addEventListener('offline', onOffline)
  window.addEventListener('online', onOnline)
  document.addEventListener('visibilitychange', onVisible)
  // HTTP 层报告断开后立刻加密探测，不等下一个周期
  const unsub = subscribeConnection(() => {
    if (state === 'lost') {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void ping(), retryMs)
    }
  })
  schedule()

  return () => {
    stopped = true
    window.clearTimeout(timer)
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('online', onOnline)
    document.removeEventListener('visibilitychange', onVisible)
    unsub()
  }
}
