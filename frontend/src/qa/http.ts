import { invalidResponseError, readJson, sendRequest, type EventSourceCtor, type FetchLike, type Validator } from '../api/http'
import type { RequestOptions, SubscribeOptions, Unsubscribe } from '../api/types'
import { validateCancelAccepted } from '../guide/contract'
import type { RetryAccepted } from '../guide/types'
import { ASK_EVENT_TYPES, validateAskAccepted, validateAskEvent, validateAskTask, validateAskThreadList } from './contract'
import type { AskAccepted, AskEvent, AskEventHandlers, AskRequest, AskTask, AskThreadList, QaClient } from './types'

export interface HttpQaClientOptions {
  baseUrl?: string
  fetch?: FetchLike
  EventSource?: EventSourceCtor
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }
const enc = encodeURIComponent

export function parseAskSse(type: string, data: string, lastEventId: string): AskEvent | null {
  if (!(ASK_EVENT_TYPES as readonly string[]).includes(type)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  const n = Number.parseInt(lastEventId, 10)
  return { type, id: Number.isFinite(n) ? n : null, data: parsed } as AskEvent
}

/** docs/spec/api-f3.md 的 HTTP 客户端；SSE 游标去重与校验机制与 F2 一致 */
export class HttpQaClient implements QaClient {
  readonly kind = 'http' as const
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike
  private readonly EventSourceImpl: EventSourceCtor | undefined

  constructor(opts: HttpQaClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? ''
    this.fetchImpl = opts.fetch ?? ((...args) => globalThis.fetch(...args))
    this.EventSourceImpl = opts.EventSource ?? (typeof EventSource !== 'undefined' ? EventSource : undefined)
  }

  private async json<T>(path: string, validate: Validator, init?: RequestInit): Promise<T> {
    const res = await sendRequest(this.fetchImpl, this.baseUrl + path, path, init)
    return readJson<T>(res, path, validate, init?.signal)
  }

  ask(paperId: string, req: AskRequest): Promise<AskAccepted> {
    return this.json(`/api/papers/${enc(paperId)}/ask`, validateAskAccepted, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(req),
    })
  }

  listThreads(paperId: string, opts: RequestOptions = {}): Promise<AskThreadList> {
    return this.json(`/api/papers/${enc(paperId)}/threads`, validateAskThreadList, { signal: opts.signal })
  }

  getAskTask(taskId: string, opts: RequestOptions = {}): Promise<AskTask> {
    return this.json(`/api/tasks/${enc(taskId)}`, validateAskTask, { signal: opts.signal })
  }

  retryTask(taskId: string): Promise<RetryAccepted> {
    return this.json(`/api/tasks/${enc(taskId)}/retry`, validateCancelAccepted, { method: 'POST' })
  }

  subscribeAskTask(taskId: string, handlers: AskEventHandlers, opts: SubscribeOptions = {}): Unsubscribe {
    const ES = this.EventSourceImpl
    if (!ES) {
      handlers.onStreamClosed?.()
      return () => {}
    }
    const es = new ES(`${this.baseUrl}/api/tasks/${enc(taskId)}/events`)
    let lastId = Number.isInteger(opts.afterEventId) && opts.afterEventId! > 0 ? opts.afterEventId! : 0
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      es.close()
    }
    const onMessage = (type: string) => (ev: Event) => {
      if (closed) return
      const me = ev as MessageEvent
      if (type === 'error' && typeof me.data !== 'string') {
        if (es.readyState === 2) {
          close()
          handlers.onStreamClosed?.()
        }
        return
      }
      const parsed = parseAskSse(type, String(me.data), me.lastEventId ?? '')
      const problems = parsed ? validateAskEvent(parsed.type, parsed.data, taskId) : [`SSE ${type} 的 data 不是合法 JSON`]
      if (!parsed || problems.length) {
        console.error(`[Peruse] 问答任务 ${taskId} 的 SSE 事件不符合 docs/spec/api-f3.md：`, problems)
        close()
        const err = invalidResponseError(`/api/tasks/${taskId}/events`, problems)
        if (handlers.onError) handlers.onError(err.apiError)
        else handlers.onStreamClosed?.()
        return
      }
      if (parsed.id !== null) {
        if (parsed.id <= lastId) return
        lastId = parsed.id
      }
      handlers.onEvent(parsed)
      if (parsed.type === 'done' || parsed.type === 'error') close()
    }
    for (const t of ASK_EVENT_TYPES) es.addEventListener(t, onMessage(t))
    return close
  }
}
