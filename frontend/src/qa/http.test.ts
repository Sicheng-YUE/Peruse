import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError } from '../api/errors'
import { HttpQaClient, parseAskSse } from './http'

class FakeEventSource {
  static instances: FakeEventSource[] = []
  url: string
  readyState = 1
  listeners = new Map<string, Set<(ev: Event) => void>>()
  closed = false
  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }
  addEventListener(type: string, cb: (ev: Event) => void) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(cb)
  }
  emit(type: string, data: unknown, lastEventId = '') {
    const ev = new MessageEvent(type, { data: typeof data === 'string' ? data : JSON.stringify(data), lastEventId })
    for (const cb of this.listeners.get(type) ?? []) cb(ev)
  }
  emitClosedError() {
    this.readyState = 2
    const ev = new Event('error')
    for (const cb of this.listeners.get('error') ?? []) cb(ev)
  }
  close() {
    this.closed = true
    this.readyState = 2
  }
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('qa/http', () => {
  it('ask / listThreads / getAskTask / retryTask 对齐 api-f3.md 路径与响应校验', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const client = new HttpQaClient({ fetch: fetchMock, EventSource: FakeEventSource as unknown as typeof EventSource })

    fetchMock.mockResolvedValueOnce(
      jsonRes({ paper_id: 'p1', task_id: 't1', thread_id: 'th1', user_message_id: 'u1', assistant_message_id: 'a1' }, 202),
    )
    const accepted = await client.ask('p1', {
      action: 'explain_zh',
      selection: { page: 1, text: 'hello', rects: [[0.1, 0.2, 0.4, 0.3]] },
    })
    expect(accepted.task_id).toBe('t1')
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/papers/p1/ask',
      expect.objectContaining({ method: 'POST' }),
    )

    fetchMock.mockResolvedValueOnce(jsonRes({ paper_id: 'p1', items: [] }))
    expect((await client.listThreads('p1')).items).toEqual([])

    fetchMock.mockResolvedValueOnce(
      jsonRes({
        id: 't1',
        paper_id: 'p1',
        kind: 'ask',
        status: 'running',
        progress: { phase: 'generate', message: '生成中' },
        error: null,
        last_event_id: 3,
        created_at: '2026-12-11T00:00:00Z',
        updated_at: '2026-12-11T00:00:01Z',
      }),
    )
    expect((await client.getAskTask('t1')).kind).toBe('ask')

    fetchMock.mockResolvedValueOnce(jsonRes({ paper_id: 'p1', task_id: 't2' }, 202))
    expect((await client.retryTask('t1')).task_id).toBe('t2')

    // 409 PROFILE_REQUIRED
    fetchMock.mockResolvedValueOnce(
      jsonRes({ error: { code: 'PROFILE_REQUIRED', message: '需要研究画像', retryable: false } }, 409),
    )
    await expect(
      client.ask('p1', { action: 'my_direction', selection: { page: 1, text: 'x', rects: [] } }),
    ).rejects.toMatchObject({ apiError: { code: 'PROFILE_REQUIRED', message: '需要研究画像', retryable: false } } satisfies Partial<ApiRequestError>)
  })

  it('subscribeAskTask 按 afterEventId 去重，终态关闭，204/断线触发 onStreamClosed', () => {
    FakeEventSource.instances = []
    const client = new HttpQaClient({ EventSource: FakeEventSource as unknown as typeof EventSource })
    const received: number[] = []
    const onStreamClosed = vi.fn()

    client.subscribeAskTask(
      't1',
      {
        onEvent: (ev) => {
          if (ev.id !== null) received.push(ev.id)
        },
        onStreamClosed,
      },
      { afterEventId: 2 },
    )

    const es = FakeEventSource.instances[0]
    const common = { task_id: 't1', paper_id: 'p1', thread_id: 'th1', message_id: 'a1' }
    es.emit('answer_delta', { ...common, attempt: 1, delta: 'old1' }, '1')
    es.emit('answer_delta', { ...common, attempt: 1, delta: 'old2' }, '2')
    es.emit('answer_delta', { ...common, attempt: 1, delta: 'new3' }, '3')
    expect(received).toEqual([3])

    es.emitClosedError()
    expect(onStreamClosed).toHaveBeenCalledTimes(1)
    expect(es.closed).toBe(true)
  })

  it('parseAskSse 忽略未知事件与非法 JSON', () => {
    expect(parseAskSse('unknown', '{}', '1')).toBeNull()
    expect(parseAskSse('answer_delta', '{bad', '1')).toBeNull()
  })
})
