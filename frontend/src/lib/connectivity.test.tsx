import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendRequest } from '../api/http'
import { ConnectionBanner } from '../components/ConnectionBanner'
import {
  getConnectionState,
  markConnectionLost,
  markConnectionOk,
  resetConnectionState,
  startConnectionMonitor,
} from './connectivity'

beforeEach(() => {
  resetConnectionState()
})
afterEach(() => {
  vi.useRealTimers()
  resetConnectionState()
})

describe('§6.2 与本机服务断开，正在重连', () => {
  it('断开时顶部出现提示，恢复后消失', () => {
    render(<ConnectionBanner />)
    expect(screen.queryByTestId('connection-banner')).toBeNull()
    act(() => markConnectionLost())
    expect(screen.getByRole('status')).toHaveTextContent('与本机服务断开，正在重连')
    expect(screen.getByRole('status')).toHaveTextContent('已加载的原文与原图仍可阅读')
    act(() => markConnectionOk())
    expect(screen.queryByTestId('connection-banner')).toBeNull()
  })

  it('HTTP 层：fetch 连不上标记断开；有任何 HTTP 应答（含 500）即视为连上；主动取消不算断开', async () => {
    const failing = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    await expect(sendRequest(failing as never, '/api/x', '/api/x')).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    expect(getConnectionState()).toBe('lost')

    const serverError = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'x', retryable: true } }), { status: 500 }))
    await expect(sendRequest(serverError as never, '/api/x', '/api/x')).rejects.toBeTruthy()
    expect(getConnectionState()).toBe('online')

    const ctrl = new AbortController()
    ctrl.abort()
    const aborted = vi.fn(async () => {
      throw new DOMException('aborted', 'AbortError')
    })
    await expect(sendRequest(aborted as never, '/api/x', '/api/x', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(getConnectionState()).toBe('online')
  })

  it('监视器：health 探测失败 → 断开并加密重试；恢复后回调 onRecovered', async () => {
    vi.useFakeTimers()
    let up = true
    const fetchImpl = vi.fn(async () => {
      if (!up) throw new TypeError('Failed to fetch')
      return new Response('{}', { status: 200 })
    })
    const onRecovered = vi.fn()
    const stop = startConnectionMonitor({ fetchImpl: fetchImpl as never, idleMs: 1000, retryMs: 200, onRecovered })
    await vi.advanceTimersByTimeAsync(1000)
    expect(getConnectionState()).toBe('online')
    up = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(getConnectionState()).toBe('lost')
    expect(onRecovered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(600)
    expect(getConnectionState()).toBe('lost')
    up = true
    await vi.advanceTimersByTimeAsync(300)
    expect(getConnectionState()).toBe('online')
    expect(onRecovered).toHaveBeenCalledTimes(1)
    stop()
    const calls = fetchImpl.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchImpl.mock.calls.length).toBe(calls)
  })

  it('浏览器 offline 事件立即标记断开', () => {
    vi.useFakeTimers()
    const stop = startConnectionMonitor({ fetchImpl: (async () => new Response('{}')) as never })
    window.dispatchEvent(new Event('offline'))
    expect(getConnectionState()).toBe('lost')
    stop()
  })
})
