import type { AdaptiveWorkspacePlan, BlockLensEntry } from './adaptiveTypes'
import { validateDoc, validateErrorEnvelope, validateImportAccepted, validateTask, validateTaskEvent } from './contract'
import { markConnectionLost, markConnectionOk } from '../lib/connectivity'
import { abortError, ApiRequestError } from './errors'
import {
  CARD_SSE_EVENT_TYPES,
  validateCardEvent,
  validateCardsAcceptedOrView,
  validateCardsView,
  validateEgressLogList,
  validateEgressPlan,
  validatePaperV2,
  validatePaperV2List,
  validateReadingState,
  validateStructure,
} from './v02Contract'
import type {
  CardEvent,
  CardEventHandlers,
  CardKey,
  CardsAccepted,
  CardsView,
  CreateCards,
  EgressAckRequest,
  EgressLogItem,
  EgressPlan,
  ModelUseV2,
  PaperV2,
  ReadingState,
  ReadingStatePatch,
  Structure,
} from './v02Types'
import type {
  ApiClient,
  ApiError,
  ImportAccepted,
  NormalizedPaperDoc,
  RequestOptions,
  SubscribeOptions,
  EgressTarget,
  Task,
  TaskEvent,
  TaskEventHandlers,
  Unsubscribe,
} from './types'

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
export const ACCEPTED_EXTENSIONS = ['.pdf', '.docx'] as const

export function fileExtension(name: string): string {
  const i = name.lastIndexOf('.')
  return i < 0 ? '' : name.slice(i).toLowerCase()
}

/** 上传前的本地预检（后端仍会按内容复核）。通过返回 null。 */
export function precheckFile(file: Pick<File, 'name' | 'size'>): ApiError | null {
  const ext = fileExtension(file.name)
  if (!(ACCEPTED_EXTENSIONS as readonly string[]).includes(ext)) {
    return {
      code: 'UNSUPPORTED_FORMAT',
      message: `「${file.name}」不是 .pdf 或 .docx 文件。`,
      retryable: false,
    }
  }
  if (file.size === 0) {
    return { code: 'INVALID_REQUEST', message: `「${file.name}」是空文件。`, retryable: false }
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { code: 'FILE_TOO_LARGE', message: `「${file.name}」超过 100 MiB 上限。`, retryable: false }
  }
  return null
}

export type FetchLike = typeof fetch
export type EventSourceCtor = new (url: string) => EventSource

export interface HttpClientOptions {
  /** 默认 ''（同源相对 URL，开发时经 Vite 代理） */
  baseUrl?: string
  fetch?: FetchLike
  EventSource?: EventSourceCtor
}

/**
 * 读错误响应。JSON 错误包按契约校验（复核必须改 7）：message 不是字符串、retryable 不是布尔值等
 * 一律当作不符合契约（INVALID_RESPONSE），不把对象塞进界面，也不把字符串 "false" 强转成 true。
 * 非 JSON 响应体（代理、网关页面）按 HTTP 状态给通用错误。
 */
async function readError(res: Response, path: string): Promise<ApiRequestError> {
  let body: unknown = undefined
  try {
    body = await res.json()
  } catch {
    /* 非 JSON 响应体 */
  }
  if (body !== undefined) {
    const problems = validateErrorEnvelope(body)
    if (problems.length === 0) {
      const e = (body as { error: ApiError }).error
      return new ApiRequestError(res.status, {
        code: e.code,
        message: e.message || `请求失败（HTTP ${res.status}）`,
        retryable: e.retryable,
      })
    }
    console.error(`[Peruse] ${path} 的错误响应（HTTP ${res.status}）不符合 docs/spec/api.md：`, problems)
    const err = invalidResponseError(`${path}（HTTP ${res.status}）`, problems)
    return new ApiRequestError(res.status, err.apiError)
  }
  return new ApiRequestError(res.status, {
    code: res.status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR',
    message: `请求失败（HTTP ${res.status}）`,
    retryable: res.status >= 500,
  })
}

export type Validator = (v: unknown) => string[]

/** 最多列出的校验问题条数（完整列表写到控制台） */
const MAX_PROBLEMS_SHOWN = 3

export function invalidResponseError(path: string, problems: string[]): ApiRequestError {
  const shown = problems.slice(0, MAX_PROBLEMS_SHOWN).join('；')
  const more = problems.length > MAX_PROBLEMS_SHOWN ? ` 等 ${problems.length} 处` : ''
  return new ApiRequestError(0, {
    code: 'INVALID_RESPONSE',
    message: `${path} 的响应不符合接口契约：${shown}${more}。`,
    retryable: false,
  })
}

/**
 * 发请求并处理失败：网络失败 → NETWORK_ERROR（主动取消 → AbortError）；非 2xx → 按契约错误包抛 ApiRequestError。
 * 成功时返回 Response，由调用方读取响应体（F2 客户端也用它，区分 200/202/204）。
 */
export async function sendRequest(fetchImpl: FetchLike, url: string, path: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? undefined
  const attempt = async (): Promise<Response> => {
    try {
      const res = await fetchImpl(url, {
        ...init,
        headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
      })
      markConnectionOk() // 有 HTTP 应答就说明本机服务在线（4xx/5xx 由调用方按错误处理）
      return res
    } catch {
      // 主动取消不是“连不上服务”，以 AbortError 抛出，由调用方忽略
      if (signal?.aborted) throw abortError(signal)
      markConnectionLost()
      throw new ApiRequestError(0, {
        code: 'NETWORK_ERROR',
        message: '无法连接本地服务。',
        retryable: true,
      })
    }
  }

  let res = await attempt()
  if (!res.ok) {
    const err = await readError(res, path)
    if (res.status === 409 && err.code === 'EGRESS_NOT_ACKNOWLEDGED' && err.apiError.retryable) {
      await new Promise((r) => setTimeout(r, 120))
      if (signal?.aborted) throw abortError(signal)
      res = await attempt()
      if (!res.ok) throw await readError(res, path)
      return res
    }
    throw err
  }
  return res
}

/** 读成功响应的 JSON 并按契约校验；validate 返回问题列表，非空即抛 INVALID_RESPONSE */
export async function readJson<T>(res: Response, path: string, validate: Validator, signal?: AbortSignal | null): Promise<T> {
  let body: unknown
  try {
    body = await res.json()
  } catch (e) {
    if (signal?.aborted) throw abortError(signal)
    throw invalidResponseError(path, [`不是合法 JSON（${e instanceof Error ? e.message : String(e)}）`])
  }
  const problems = validate(body)
  if (problems.length) {
    console.error(`[Peruse] ${path} 响应不符合接口契约：`, problems)
    throw invalidResponseError(path, problems)
  }
  return body as T
}

/** 发请求并按契约校验成功响应 */
export async function requestJson<T>(fetchImpl: FetchLike, url: string, path: string, validate: Validator, init?: RequestInit): Promise<T> {
  const res = await sendRequest(fetchImpl, url, path, init)
  return readJson<T>(res, path, validate, init?.signal)
}

const SSE_EVENT_TYPES = ['progress', 'structure_updated', 'done', 'error'] as const

export function parseSseEvent(type: string, data: string, lastEventId: string): TaskEvent | null {
  if (!(SSE_EVENT_TYPES as readonly string[]).includes(type)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  const n = Number.parseInt(lastEventId, 10)
  const id = Number.isFinite(n) ? n : null
  return { type, id, data: parsed } as TaskEvent
}

export function parseCardSseEvent(type: string, data: string, lastEventId: string): CardEvent | null {
  if (!(CARD_SSE_EVENT_TYPES as readonly string[]).includes(type)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  const n = Number.parseInt(lastEventId, 10)
  const id = Number.isFinite(n) ? n : null
  return { type, id, data: parsed } as CardEvent
}

export class HttpApiClient implements ApiClient {
  readonly kind = 'http' as const
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike
  private readonly EventSourceImpl: EventSourceCtor | undefined

  constructor(opts: HttpClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? ''
    this.fetchImpl = opts.fetch ?? ((...args) => globalThis.fetch(...args))
    this.EventSourceImpl = opts.EventSource ?? (typeof EventSource !== 'undefined' ? EventSource : undefined)
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`
  }

  private request<T>(path: string, validate: Validator, init?: RequestInit): Promise<T> {
    return requestJson<T>(this.fetchImpl, this.url(path), path, validate, init)
  }

  async listPapers(opts: RequestOptions = {}): Promise<PaperV2[]> {
    const body = await this.request<{ items: PaperV2[] }>('/api/papers', validatePaperV2List, { signal: opts.signal })
    return body.items
  }

  getPaper(id: string, opts: RequestOptions = {}): Promise<PaperV2> {
    return this.request<PaperV2>(`/api/papers/${encodeURIComponent(id)}`, validatePaperV2, { signal: opts.signal })
  }

  getPaperDoc(id: string, opts: RequestOptions = {}): Promise<NormalizedPaperDoc> {
    return this.request<NormalizedPaperDoc>(`/api/papers/${encodeURIComponent(id)}/doc`, validateDoc, { signal: opts.signal })
  }

  async uploadPaper(file: File): Promise<ImportAccepted> {
    const pre = precheckFile(file)
    if (pre) throw new ApiRequestError(pre.code === 'FILE_TOO_LARGE' ? 413 : pre.code === 'UNSUPPORTED_FORMAT' ? 415 : 422, pre)
    const form = new FormData()
    form.append('file', file, file.name)
    return this.request<ImportAccepted>('/api/papers', validateImportAccepted, { method: 'POST', body: form })
  }

  importArxiv(identifier: string): Promise<ImportAccepted> {
    return this.request<ImportAccepted>('/api/papers/arxiv', validateImportAccepted, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: identifier.trim() }),
    })
  }

  getTask(id: string, opts: RequestOptions = {}): Promise<Task> {
    return this.request<Task>(`/api/tasks/${encodeURIComponent(id)}`, validateTask, { signal: opts.signal })
  }

  retryTask(taskId: string): Promise<ImportAccepted> {
    return this.request<ImportAccepted>(`/api/tasks/${encodeURIComponent(taskId)}/retry`, validateImportAccepted, {
      method: 'POST',
    })
  }

  viewerPdfUrl(paperId: string): string {
    return this.url(`/api/papers/${encodeURIComponent(paperId)}/viewer.pdf`)
  }

  /**
   * 订阅任务 SSE。原生 EventSource 断线重连时自动带 Last-Event-ID；
   * 这里另按 id 去重：首包起就丢弃 id ≤ opts.afterEventId（已由 GET 任务处理过）的重放事件。服务端对“终态已读完”返回 204，EventSource 会直接进入 CLOSED，
   * 此时回调 onStreamClosed，由调用方 GET 任务确认终态。
   */
  subscribeTask(taskId: string, handlers: TaskEventHandlers, opts: SubscribeOptions = {}): Unsubscribe {
    const ES = this.EventSourceImpl
    if (!ES) {
      handlers.onStreamClosed?.()
      return () => {}
    }
    const es = new ES(this.url(`/api/tasks/${encodeURIComponent(taskId)}/events`))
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
        // 普通连接错误：EventSource 会自行重连；若已 CLOSED（204/非 200）则交给调用方轮询
        if (es.readyState === 2 /* CLOSED */) {
          close()
          handlers.onStreamClosed?.()
        }
        return
      }
      const parsed = parseSseEvent(type, String(me.data), me.lastEventId ?? '')
      // 已知事件的数据必须符合契约，否则不交给界面（data:null 等会在渲染时白屏），关闭订阅并报告错误（复核必须改 7）
      const problems = parsed ? validateTaskEvent(parsed.type, parsed.data, taskId) : [`SSE ${type} 的 data 不是合法 JSON`]
      if (!parsed || problems.length) {
        console.error(`[Peruse] 任务 ${taskId} 的 SSE 事件不符合 docs/spec/api.md：`, problems)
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

    for (const t of SSE_EVENT_TYPES) es.addEventListener(t, onMessage(t))
    return close
  }

  // ---------- v0.2 api-v02.md HTTP 方法 ----------

  private v02Json<T>(path: string, validate: Validator, init?: RequestInit): Promise<T> {
    return requestJson<T>(this.fetchImpl, this.url(path), path, validate, init)
  }

  getPaperStructure(paperId: string, opts?: RequestOptions): Promise<Structure> {
    return this.v02Json<Structure>(`/api/papers/${encodeURIComponent(paperId)}/structure`, validateStructure, {
      signal: opts?.signal,
    })
  }

  getPaperAdaptive(paperId: string, opts?: RequestOptions): Promise<AdaptiveWorkspacePlan> {
    return this.v02Json<AdaptiveWorkspacePlan>(
      `/api/papers/${encodeURIComponent(paperId)}/adaptive`,
      (data) => (!data || typeof data !== 'object' || !('archetype' in data) ? ['AdaptiveWorkspacePlan 无效'] : []),
      { signal: opts?.signal },
    )
  }

  enhancePaperAdaptive(paperId: string): Promise<AdaptiveWorkspacePlan> {
    return this.v02Json<AdaptiveWorkspacePlan>(
      `/api/papers/${encodeURIComponent(paperId)}/adaptive/enhance`,
      (data) => (!data || typeof data !== 'object' || !('archetype' in data) ? ['AdaptiveWorkspacePlan 无效'] : []),
      { method: 'POST' },
    )
  }

  explainAdaptiveBlock(paperId: string, blockId: string): Promise<BlockLensEntry> {
    return this.v02Json<BlockLensEntry>(
      `/api/papers/${encodeURIComponent(paperId)}/adaptive/explain-block`,
      (data) => (!data || typeof data !== 'object' || !('beginner_takeaway' in data) ? ['BlockLensEntry 无效'] : []),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ block_id: blockId }),
      },
    )
  }

  getPaperCards(
    paperId: string,
    opts?: RequestOptions & { lang?: 'zh' | 'en'; perspective?: 'profile' | 'generic' },
  ): Promise<CardsView> {
    const q = new URLSearchParams()
    if (opts?.lang) q.set('lang', opts.lang)
    if (opts?.perspective) q.set('perspective', opts.perspective)
    const suffix = q.toString() ? `?${q.toString()}` : ''
    return this.v02Json<CardsView>(`/api/papers/${encodeURIComponent(paperId)}/cards${suffix}`, validateCardsView, {
      signal: opts?.signal,
    })
  }

  createPaperCards(paperId: string, req: CreateCards = {}): Promise<CardsAccepted | CardsView> {
    return this.v02Json<CardsAccepted | CardsView>(
      `/api/papers/${encodeURIComponent(paperId)}/cards`,
      validateCardsAcceptedOrView,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
      },
    )
  }

  subscribePaperCards(
    paperId: string,
    taskId: string,
    handlers: CardEventHandlers,
    opts: SubscribeOptions = {},
  ): Unsubscribe {
    const ES = this.EventSourceImpl
    if (!ES) {
      handlers.onStreamClosed?.()
      return () => {}
    }
    const path = `/api/papers/${encodeURIComponent(paperId)}/cards/events?task_id=${encodeURIComponent(taskId)}`
    const es = new ES(this.url(path))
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
        if (es.readyState === 2 /* CLOSED */) {
          close()
          handlers.onStreamClosed?.()
        }
        return
      }
      const parsed = parseCardSseEvent(type, String(me.data), me.lastEventId ?? '')
      const problems = parsed ? validateCardEvent(parsed.type, parsed.data, taskId) : [`CardSSE ${type} 的 data 不是合法 JSON`]
      if (!parsed || problems.length) {
        console.error(`[Peruse] 卡片任务 ${taskId} 的 SSE 事件不符合 docs/spec/api-v02.md：`, problems)
        close()
        const err = invalidResponseError(path, problems)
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

    for (const t of CARD_SSE_EVENT_TYPES) es.addEventListener(t, onMessage(t))
    return close
  }

  cancelCardTask(taskId: string, card?: CardKey): Promise<ImportAccepted> {
    const init: RequestInit = card
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ card }) }
      : { method: 'POST' }
    return this.request<ImportAccepted>(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, validateImportAccepted, init)
  }

  async acknowledgeEgress(req: EgressAckRequest): Promise<void> {
    await sendRequest(this.fetchImpl, this.url('/api/settings/egress-ack'), '/api/settings/egress-ack', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    })
  }

  async revokeEgressAck(req: EgressAckRequest): Promise<void> {
    await sendRequest(this.fetchImpl, this.url('/api/settings/egress-ack'), '/api/settings/egress-ack', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    })
  }

  getGlobalEgressPlan(
    use: 'profile_extract' = 'profile_extract',
    opts?: RequestOptions & EgressTarget,
  ): Promise<EgressPlan> {
    const q = new URLSearchParams({ use })
    if (opts?.provider) q.set('provider', opts.provider)
    if (opts?.variant) q.set('variant', opts.variant)
    if (opts?.model) q.set('model', opts.model)
    return this.v02Json<EgressPlan>(`/api/egress?${q.toString()}`, validateEgressPlan, {
      signal: opts?.signal,
    })
  }

  updatePaperMetadata(
    paperId: string,
    patch: { title?: string; authors?: string[]; year?: number | null },
  ): Promise<PaperV2> {
    return this.v02Json<PaperV2>(
      `/api/papers/${encodeURIComponent(paperId)}`,
      validatePaperV2,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    )
  }

  async deletePaper(paperId: string): Promise<void> {
    await sendRequest(
      this.fetchImpl,
      this.url(`/api/papers/${encodeURIComponent(paperId)}`),
      `/api/papers/${encodeURIComponent(paperId)}`,
      { method: 'DELETE' },
    )
  }

  async exportPaper(
    paperId: string,
    format: 'markdown' | 'paperlibrary' = 'markdown',
  ): Promise<
    | { format: 'markdown'; filename: string; content: string }
    | { format: 'paperlibrary'; folder: string; meta_yaml: string; notes_md: string }
  > {
    const res = await sendRequest(
      this.fetchImpl,
      this.url(`/api/papers/${encodeURIComponent(paperId)}/export?format=${encodeURIComponent(format)}`),
      `/api/papers/${encodeURIComponent(paperId)}/export`,
    )
    return (await res.json()) as
      | { format: 'markdown'; filename: string; content: string }
      | { format: 'paperlibrary'; folder: string; meta_yaml: string; notes_md: string }
  }

  getReadingState(paperId: string, opts?: RequestOptions): Promise<ReadingState> {
    return this.v02Json<ReadingState>(
      `/api/papers/${encodeURIComponent(paperId)}/reading-state`,
      validateReadingState,
      { signal: opts?.signal },
    )
  }

  updateReadingState(paperId: string, patch: ReadingStatePatch): Promise<ReadingState> {
    return this.v02Json<ReadingState>(
      `/api/papers/${encodeURIComponent(paperId)}/reading-state`,
      validateReadingState,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    )
  }

  beaconReadingState(paperId: string, patch: ReadingStatePatch): boolean {
    const target = this.url(`/api/papers/${encodeURIComponent(paperId)}/reading-state`)
    const payload = JSON.stringify(patch)
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' })
      return navigator.sendBeacon(target, blob)
    }
    void this.fetchImpl(target, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: payload,
    }).catch(() => {})
    return true
  }

  getEgressPlan(
    paperId: string,
    use: ModelUseV2 = 'cards',
    card?: CardKey,
    opts?: RequestOptions & EgressTarget,
  ): Promise<EgressPlan> {
    const q = new URLSearchParams({ use })
    if (card) q.set('card', card)
    if (opts?.provider) q.set('provider', opts.provider)
    if (opts?.variant) q.set('variant', opts.variant)
    if (opts?.model) q.set('model', opts.model)
    if (opts?.action) q.set('action', opts.action)
    return this.v02Json<EgressPlan>(`/api/papers/${encodeURIComponent(paperId)}/egress?${q.toString()}`, validateEgressPlan, {
      signal: opts?.signal,
    })
  }

  async getEgressLog(limit = 100, opts?: RequestOptions): Promise<EgressLogItem[]> {
    const res = await this.v02Json<{ items: EgressLogItem[] }>(
      `/api/egress-log?limit=${limit}`,
      validateEgressLogList,
      { signal: opts?.signal },
    )
    return res.items
  }
}
