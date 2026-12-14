/** 画像接口的 HTTP 客户端，按 docs/spec/api-f4.md「端点」表；成功响应逐个按契约校验。 */
import { validateErrorEnvelope } from '../api/contract'
import { abortError, ApiRequestError } from '../api/errors'
import { invalidResponseError } from '../api/http'
import type { ApiError, RequestOptions } from '../api/types'
import { validateActive, validateCandidateBatch, validateProfile, validateProfileList } from './contract'
import type { CandidateBatch, CreateProfile, DocumentKind, MergeRequest, ProfileClient, ProfileList, ResearchProfile, UpdateProfile } from './types'

type FetchLike = typeof fetch
type Validator = (v: unknown) => string[]

async function readError(res: Response, path: string): Promise<ApiRequestError> {
  let body: unknown = undefined
  try {
    body = await res.json()
  } catch {
    /* 非 JSON */
  }
  if (body !== undefined) {
    const problems = validateErrorEnvelope(body)
    if (problems.length === 0) {
      const e = (body as { error: ApiError }).error
      return new ApiRequestError(res.status, { code: e.code, message: e.message || `请求失败（HTTP ${res.status}）`, retryable: e.retryable })
    }
    return new ApiRequestError(res.status, invalidResponseError(`${path}（HTTP ${res.status}）`, problems).apiError)
  }
  return new ApiRequestError(res.status, {
    code: res.status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR',
    message: `请求失败（HTTP ${res.status}）`,
    retryable: res.status >= 500,
  })
}

const enc = encodeURIComponent

export class HttpProfileClient implements ProfileClient {
  readonly kind = 'http' as const
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike

  constructor(opts: { baseUrl?: string; fetch?: FetchLike } = {}) {
    this.baseUrl = opts.baseUrl ?? ''
    this.fetchImpl = opts.fetch ?? ((...args) => globalThis.fetch(...args))
  }

  private async send(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers: { Accept: 'application/json', ...(init.headers ?? {}) } })
    } catch {
      if (init.signal?.aborted) throw abortError(init.signal)
      throw new ApiRequestError(0, { code: 'NETWORK_ERROR', message: '无法连接本地服务。', retryable: true })
    }
    if (!res.ok) throw await readError(res, path)
    return res
  }

  private async json<T>(path: string, validate: Validator, init: RequestInit = {}): Promise<T> {
    const res = await this.send(path, init)
    let body: unknown
    try {
      body = await res.json()
    } catch {
      if (init.signal?.aborted) throw abortError(init.signal)
      throw invalidResponseError(path, ['响应不是 JSON'])
    }
    const problems = validate(body)
    if (problems.length > 0) {
      console.error(`[Peruse] ${path} 的响应不符合 docs/spec/api-f4.md：`, problems)
      throw invalidResponseError(path, problems)
    }
    return body as T
  }

  private withJson(method: string, body: unknown, signal?: AbortSignal): RequestInit {
    return { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal }
  }

  listProfiles(opts?: RequestOptions): Promise<ProfileList> {
    return this.json('/api/profiles', validateProfileList, { signal: opts?.signal })
  }

  getProfile(id: string, opts?: RequestOptions): Promise<ResearchProfile> {
    return this.json(`/api/profiles/${enc(id)}`, validateProfile, { signal: opts?.signal })
  }

  createProfile(body: CreateProfile): Promise<ResearchProfile> {
    return this.json('/api/profiles', validateProfile, this.withJson('POST', body))
  }

  updateProfile(id: string, body: UpdateProfile): Promise<ResearchProfile> {
    return this.json(`/api/profiles/${enc(id)}`, validateProfile, this.withJson('PATCH', body))
  }

  async deleteProfile(id: string): Promise<void> {
    await this.send(`/api/profiles/${enc(id)}`, { method: 'DELETE' })
  }

  setActiveProfile(id: string): Promise<{ active_profile_id: string | null }> {
    return this.json('/api/profiles/active', validateActive, this.withJson('PUT', { profile_id: id }))
  }

  importText(id: string, text: string, opts?: RequestOptions): Promise<CandidateBatch> {
    return this.json(`/api/profiles/${enc(id)}/import/text`, validateCandidateBatch, this.withJson('POST', { text }, opts?.signal))
  }

  importDocument(id: string, file: File, kind: DocumentKind, opts?: RequestOptions): Promise<CandidateBatch> {
    const form = new FormData()
    form.append('file', file)
    form.append('kind', kind)
    return this.json(`/api/profiles/${enc(id)}/import/document`, validateCandidateBatch, { method: 'POST', body: form, signal: opts?.signal })
  }

  importPaperLibrary(id: string, deep: boolean, opts?: RequestOptions): Promise<CandidateBatch> {
    return this.json(`/api/profiles/${enc(id)}/import/paperlibrary`, validateCandidateBatch, this.withJson('POST', { deep }, opts?.signal))
  }

  merge(id: string, body: MergeRequest): Promise<ResearchProfile> {
    return this.json(`/api/profiles/${enc(id)}/merge`, validateProfile, this.withJson('POST', body))
  }
}
