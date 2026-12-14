import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError, isAbortError, presentError } from './errors'
import { HttpApiClient, parseSseEvent, precheckFile } from './http'
import type { TaskEvent } from './types'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function clientWith(fetchImpl: ReturnType<typeof vi.fn>) {
  return new HttpApiClient({ fetch: fetchImpl as unknown as typeof fetch })
}

const PAPER = {
  id: 'p1',
  source_type: 'pdf',
  metadata: {
    title: 'T',
    authors: [],
    year: null,
    abstract: null,
    original_filename: 'a.pdf',
    source_url: null,
    arxiv_id: null,
    page_count: null,
  },
  status: 'queued',
  task_id: 't1',
  created_at: '2026-12-10T00:00:00Z',
  updated_at: '2026-12-10T00:00:00Z',
}

const DOC = {
  schema_version: 1,
  paper_id: 'p1',
  source_type: 'pdf',
  metadata: { ...PAPER.metadata, page_count: 1 },
  viewer_asset: { url: '/api/papers/p1/viewer.pdf', media_type: 'application/pdf' },
  blocks: [
    { block_id: 'h1', type: 'heading', section_path: ['h1'], heading_level: 1, markdown_latex: '# A', page: 1, bbox: [0.1, 0.1, 0.9, 0.2] },
  ],
}

const TASK = {
  id: 't1',
  paper_id: 'p1',
  status: 'queued',
  progress: { phase: 'queued', message: '排队' },
  error: null,
  last_event_id: 0,
  created_at: '2026-12-10T00:00:00Z',
  updated_at: '2026-12-10T00:00:00Z',
}

describe('HttpApiClient 请求', () => {
  it('GET /api/papers 解包 items', async () => {
    const f = vi.fn().mockResolvedValue(jsonResponse({ items: [PAPER] }))
    const papers = await clientWith(f).listPapers()
    expect(f).toHaveBeenCalledWith('/api/papers', expect.objectContaining({ headers: { Accept: 'application/json' } }))
    expect(papers).toEqual([PAPER])
  })

  it('路径参数做 URL 编码', async () => {
    // 每个端点回契约形状的响应体（客户端会做运行时校验）
    const f = vi.fn().mockImplementation(async (url: string) =>
      jsonResponse(url.endsWith('/doc') ? DOC : url.startsWith('/api/tasks/') ? TASK : PAPER),
    )
    const c = clientWith(f)
    await c.getPaper('a/b c')
    expect(f.mock.calls[0][0]).toBe('/api/papers/a%2Fb%20c')
    await c.getPaperDoc('p1')
    expect(f.mock.calls[1][0]).toBe('/api/papers/p1/doc')
    await c.getTask('t1')
    expect(f.mock.calls[2][0]).toBe('/api/tasks/t1')
    expect(c.viewerPdfUrl('p1')).toBe('/api/papers/p1/viewer.pdf')
  })

  it('POST /api/papers 以 multipart 字段 file 上传', async () => {
    const f = vi.fn().mockResolvedValue(jsonResponse({ paper_id: 'p1', task_id: 't1' }, 202))
    const file = new File(['%PDF-1.4'], 'Paper.PDF', { type: 'application/pdf' })
    const r = await clientWith(f).uploadPaper(file)
    expect(r).toEqual({ paper_id: 'p1', task_id: 't1' })
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('/api/papers')
    expect(init.method).toBe('POST')
    expect(init.body).toBeInstanceOf(FormData)
    expect((init.body as FormData).get('file')).toBeInstanceOf(File)
  })

  it('上传前本地拒绝不支持的格式，不发请求', async () => {
    const f = vi.fn()
    const err = await clientWith(f)
      .uploadPaper(new File(['x'], 'notes.txt'))
      .catch((e) => e)
    expect(err).toBeInstanceOf(ApiRequestError)
    expect(err.status).toBe(415)
    expect(err.code).toBe('UNSUPPORTED_FORMAT')
    expect(f).not.toHaveBeenCalled()
  })

  it('POST /api/papers/arxiv 发送 {identifier}', async () => {
    const f = vi.fn().mockResolvedValue(jsonResponse({ paper_id: 'p2', task_id: 't2' }, 202))
    await clientWith(f).importArxiv('  https://arxiv.org/abs/1706.03762 ')
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('/api/papers/arxiv')
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(init.body)).toEqual({ identifier: 'https://arxiv.org/abs/1706.03762' })
  })

  it('重试走 POST /api/tasks/{id}/retry', async () => {
    const f = vi.fn().mockResolvedValue(jsonResponse({ paper_id: 'p1', task_id: 't9' }, 202))
    const r = await clientWith(f).retryTask('t1')
    expect(f.mock.calls[0][0]).toBe('/api/tasks/t1/retry')
    expect(f.mock.calls[0][1].method).toBe('POST')
    expect(r.task_id).toBe('t9')
  })
})

describe('HttpApiClient 错误', () => {
  it('解析契约错误包 {error:{code,message,retryable}}', async () => {
    const f = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: { code: 'INVALID_ARXIV_ID', message: '无效', retryable: false } }, 422))
    const err = await clientWith(f)
      .importArxiv('xx')
      .catch((e) => e)
    expect(err).toBeInstanceOf(ApiRequestError)
    expect(err.status).toBe(422)
    expect(err.apiError).toEqual({ code: 'INVALID_ARXIV_ID', message: '无效', retryable: false })
  })

  it('409 DOC_NOT_READY 透传', async () => {
    const f = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: { code: 'DOC_NOT_READY', message: '未就绪', retryable: true } }, 409))
    const err = await clientWith(f)
      .getPaperDoc('p1')
      .catch((e) => e)
    expect(err.code).toBe('DOC_NOT_READY')
  })

  it('非 JSON 错误体兜底', async () => {
    const f = vi.fn().mockResolvedValue(new Response('oops', { status: 502 }))
    const err = await clientWith(f)
      .listPapers()
      .catch((e) => e)
    expect(err.status).toBe(502)
    expect(err.code).toBe('INTERNAL_ERROR')
    expect(err.apiError.retryable).toBe(true)
  })

  it('fetch 失败映射为 NETWORK_ERROR', async () => {
    const f = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const err = await clientWith(f)
      .listPapers()
      .catch((e) => e)
    expect(err.code).toBe('NETWORK_ERROR')
    expect(err.status).toBe(0)
  })
})

describe('precheckFile', () => {
  it('接受 .pdf/.docx（忽略大小写），拒绝其他、空文件与超限', () => {
    expect(precheckFile({ name: 'a.PDF', size: 10 })).toBeNull()
    expect(precheckFile({ name: 'a.docx', size: 10 })).toBeNull()
    expect(precheckFile({ name: 'a.doc', size: 10 })?.code).toBe('UNSUPPORTED_FORMAT')
    expect(precheckFile({ name: 'a.pdf', size: 0 })?.code).toBe('INVALID_REQUEST')
    expect(precheckFile({ name: 'a.pdf', size: 100 * 1024 * 1024 + 1 })?.code).toBe('FILE_TOO_LARGE')
  })
})

/** 最小 EventSource 替身 */
class FakeEventSource {
  static instances: FakeEventSource[] = []
  readyState = 0
  closed = false
  listeners = new Map<string, ((e: Event) => void)[]>()
  constructor(public url: string) {
    FakeEventSource.instances.push(this)
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  close() {
    this.closed = true
    this.readyState = 2
  }
  emit(type: string, data: unknown, id: string) {
    const ev = new MessageEvent(type, { data: JSON.stringify(data), lastEventId: id })
    this.listeners.get(type)?.forEach((fn) => fn(ev))
  }
  emitRaw(type: string, data: string, id: string) {
    const ev = new MessageEvent(type, { data, lastEventId: id })
    this.listeners.get(type)?.forEach((fn) => fn(ev))
  }
  networkError(closed: boolean) {
    if (closed) this.readyState = 2
    this.listeners.get('error')?.forEach((fn) => fn(new Event('error')))
  }
}

function sseClient() {
  FakeEventSource.instances = []
  return new HttpApiClient({
    fetch: vi.fn() as unknown as typeof fetch,
    EventSource: FakeEventSource as unknown as new (url: string) => EventSource,
  })
}

describe('subscribeTask (SSE)', () => {
  const progress = (phase: string) => ({
    task_id: 't1',
    paper_id: 'p1',
    status: 'running',
    progress: { phase, message: phase },
  })

  it('订阅 /api/tasks/{id}/events，分发 progress 并在 done 后关闭', () => {
    const events: TaskEvent[] = []
    const c = sseClient()
    c.subscribeTask('t1', { onEvent: (e) => events.push(e) })
    const es = FakeEventSource.instances[0]
    expect(es.url).toBe('/api/tasks/t1/events')
    es.emit('progress', progress('parse'), '1')
    es.emit('done', { task_id: 't1', paper_id: 'p1', status: 'succeeded' }, '2')
    expect(events.map((e) => [e.type, e.id])).toEqual([
      ['progress', 1],
      ['done', 2],
    ])
    expect(es.closed).toBe(true)
  })

  it('按事件 id 去重（重连重放）', () => {
    const events: TaskEvent[] = []
    sseClient().subscribeTask('t1', { onEvent: (e) => events.push(e) })
    const es = FakeEventSource.instances[0]
    es.emit('progress', progress('parse'), '1')
    es.emit('progress', progress('parse'), '1')
    es.emit('progress', progress('save'), '2')
    expect(events).toHaveLength(2)
  })

  it('首包起按 afterEventId 丢弃已处理事件（清理第 6 条）', () => {
    const events: TaskEvent[] = []
    sseClient().subscribeTask('t1', { onEvent: (e) => events.push(e) }, { afterEventId: 2 })
    const es = FakeEventSource.instances[0]
    // 原生 EventSource 首连不带 Last-Event-ID，服务端从头重放
    es.emit('progress', progress('queued'), '1')
    es.emit('progress', progress('parse'), '2')
    es.emit('progress', progress('save'), '3')
    es.emit('done', { task_id: 't1', paper_id: 'p1', status: 'succeeded' }, '4')
    expect(events.map((e) => e.id)).toEqual([3, 4])
  })

  it('带 JSON 的 error 事件是任务失败；普通网络错误不算', () => {
    const events: TaskEvent[] = []
    const onStreamClosed = vi.fn()
    sseClient().subscribeTask('t1', { onEvent: (e) => events.push(e), onStreamClosed })
    const es = FakeEventSource.instances[0]
    es.networkError(false) // 自动重连中
    expect(events).toHaveLength(0)
    expect(onStreamClosed).not.toHaveBeenCalled()
    const apiErr = { code: 'PDF_ENCRYPTED', message: '加密', retryable: false }
    es.emit('error', { task_id: 't1', paper_id: 'p1', status: 'failed', error: apiErr }, '3')
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('error')
    expect(events[0].type === 'error' && events[0].data.error).toEqual(apiErr)
    expect(es.closed).toBe(true)
  })

  it('流被关闭（如 204 终态已读完）时回调 onStreamClosed', () => {
    const onStreamClosed = vi.fn()
    sseClient().subscribeTask('t1', { onEvent: () => {}, onStreamClosed })
    FakeEventSource.instances[0].networkError(true)
    expect(onStreamClosed).toHaveBeenCalledTimes(1)
  })

  it('取消订阅会关闭连接', () => {
    const unsub = sseClient().subscribeTask('t1', { onEvent: () => {} })
    unsub()
    expect(FakeEventSource.instances[0].closed).toBe(true)
  })

  it('parseSseEvent 忽略未知事件与坏 JSON', () => {
    expect(parseSseEvent('thinking', '{}', '1')).toBeNull()
    expect(parseSseEvent('progress', 'not json', '1')).toBeNull()
    expect(parseSseEvent('done', '{"paper_id":"p"}', '')?.id).toBeNull()
  })
})

describe('HttpApiClient 取消（清理第 5 条）', () => {
  it('GET 把 signal 传给 fetch；取消后以 AbortError 拒绝，而不是 NETWORK_ERROR', async () => {
    const f = vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }),
    )
    const c = clientWith(f)
    for (const call of [
      (s: AbortSignal) => c.listPapers({ signal: s }),
      (s: AbortSignal) => c.getPaper('p1', { signal: s }),
      (s: AbortSignal) => c.getPaperDoc('p1', { signal: s }),
      (s: AbortSignal) => c.getTask('t1', { signal: s }),
    ]) {
      const ctrl = new AbortController()
      const p = call(ctrl.signal)
      expect(f.mock.lastCall![1].signal).toBe(ctrl.signal)
      ctrl.abort()
      const err = await p.catch((e: unknown) => e)
      expect(isAbortError(err)).toBe(true)
      expect(err).not.toBeInstanceOf(ApiRequestError)
    }
  })

  it('fetch 实现不认 signal 时，取消后读取的网络错误也按 AbortError 处理', async () => {
    const f = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const ctrl = new AbortController()
    ctrl.abort()
    const err = await clientWith(f).getPaper('p1', { signal: ctrl.signal }).catch((e: unknown) => e)
    expect(isAbortError(err)).toBe(true)
  })

  it('未取消时网络失败仍是 NETWORK_ERROR', async () => {
    const f = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const err = await clientWith(f).getPaper('p1', { signal: new AbortController().signal }).catch((e: unknown) => e)
    expect((err as ApiRequestError).code).toBe('NETWORK_ERROR')
  })
})

describe('HttpApiClient 运行时响应校验（清理第 7 条）', () => {
  const silence = () => vi.spyOn(console, 'error').mockImplementation(() => {})

  it('成功响应符合契约时原样返回', async () => {
    const f = vi.fn().mockImplementation(async (url: string) => jsonResponse(url.endsWith('/doc') ? DOC : TASK))
    const c = clientWith(f)
    expect(await c.getPaperDoc('p1')).toEqual(DOC)
    expect(await c.getTask('t1')).toEqual(TASK)
  })

  it.each([
    ['getPaper 缺字段', (c: HttpApiClient) => c.getPaper('p1'), { ...PAPER, status: undefined }, /Paper\.status 缺失/],
    ['listPapers 某一项坏', (c: HttpApiClient) => c.listPapers(), { items: [PAPER, { ...PAPER, created_at: 'yesterday' }] }, /items\[1\]/],
    ['listPapers 不是 {items}', (c: HttpApiClient) => c.listPapers(), [PAPER], /items/],
    ['getPaperDoc bbox 越界', (c: HttpApiClient) => c.getPaperDoc('p1'), { ...DOC, blocks: [{ ...DOC.blocks[0], bbox: [0, 0, 2, 1] }] }, /bbox/],
    ['getTask 状态未知', (c: HttpApiClient) => c.getTask('t1'), { ...TASK, status: 'paused' }, /Task\.status/],
    ['importArxiv 缺 task_id', (c: HttpApiClient) => c.importArxiv('1706.03762'), { paper_id: 'p1' }, /task_id/],
  ])('%s → INVALID_RESPONSE，带具体问题', async (_name, call, body, re) => {
    const spy = silence()
    const f = vi.fn().mockResolvedValue(jsonResponse(body))
    const err = await call(clientWith(f)).catch((e: unknown) => e)
    spy.mockRestore()
    expect(err).toBeInstanceOf(ApiRequestError)
    expect((err as ApiRequestError).code).toBe('INVALID_RESPONSE')
    expect((err as ApiRequestError).apiError.retryable).toBe(false)
    expect((err as ApiRequestError).message).toMatch(re)
  })

  it('2xx 但不是 JSON → INVALID_RESPONSE', async () => {
    const f = vi.fn().mockResolvedValue(new Response('<html>', { status: 200 }))
    const err = await clientWith(f).getPaper('p1').catch((e: unknown) => e)
    expect((err as ApiRequestError).code).toBe('INVALID_RESPONSE')
  })

  it('错误码有界面标题与建议', () => {
    const p = presentError({ code: 'INVALID_RESPONSE', message: 'x', retryable: false })
    expect(p.title).toBe('本地服务返回的数据格式不对')
    expect(p.hint).toMatch(/版本/)
  })
})

describe('错误包与 SSE 事件按契约校验，不让坏数据进界面（复核必须改 7）', () => {
  const silence = () => vi.spyOn(console, 'error').mockImplementation(() => {})

  it('404 的 message 是对象 → INVALID_RESPONSE，message 为可读字符串，保留 HTTP 状态', async () => {
    const spy = silence()
    const f = vi.fn().mockResolvedValue(jsonResponse({ error: { code: 'NOT_FOUND', message: { zh: '不存在' }, retryable: false } }, 404))
    const err = (await clientWith(f).getPaper('p1').catch((e: unknown) => e)) as ApiRequestError
    spy.mockRestore()
    expect(err.status).toBe(404)
    expect(err.code).toBe('INVALID_RESPONSE')
    expect(typeof err.apiError.message).toBe('string')
    expect(err.apiError.message).toMatch(/message/)
  })

  it('retryable 为字符串 "false" 不会被强转成 true', async () => {
    const spy = silence()
    const f = vi.fn().mockResolvedValue(jsonResponse({ error: { code: 'INTERNAL_ERROR', message: '坏了', retryable: 'false' } }, 500))
    const err = (await clientWith(f).getPaper('p1').catch((e: unknown) => e)) as ApiRequestError
    spy.mockRestore()
    expect(err.apiError.retryable).toBe(false)
    expect(err.code).toBe('INVALID_RESPONSE')
  })

  it('符合契约的错误包照常解析', async () => {
    const f = vi.fn().mockResolvedValue(jsonResponse({ error: { code: 'NOT_FOUND', message: '不存在', retryable: false } }, 404))
    await expect(clientWith(f).getPaper('p1')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND', apiError: { message: '不存在' } })
  })

  it.each([
    ['data:null', 'progress', 'null'],
    ['progress 缺 progress', 'progress', JSON.stringify({ task_id: 't1', paper_id: 'p1', status: 'running' })],
    ['error 的 message 是对象', 'error', JSON.stringify({ task_id: 't1', paper_id: 'p1', status: 'failed', error: { code: 'X', message: {}, retryable: false } })],
    ['done 的状态不对', 'done', JSON.stringify({ task_id: 't1', paper_id: 'p1', status: 'failed' })],
    ['task_id 不是订阅的任务', 'done', JSON.stringify({ task_id: 'other', paper_id: 'p1', status: 'succeeded' })],
    ['坏 JSON', 'progress', '{oops'],
  ])('SSE %s → 不分发事件，关闭订阅并回调 onError(INVALID_RESPONSE)', (_name, type, raw) => {
    const spy = silence()
    const onEvent = vi.fn()
    const onError = vi.fn()
    sseClient().subscribeTask('t1', { onEvent, onError })
    const es = FakeEventSource.instances[0]
    es.emitRaw(type, raw, '1')
    spy.mockRestore()
    expect(onEvent).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_RESPONSE', retryable: false }))
    expect(typeof onError.mock.calls[0][0].message).toBe('string')
    expect(es.closed).toBe(true)
  })
})
