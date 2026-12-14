import { readJson, sendRequest, type FetchLike, type Validator } from '../api/http'
import { validateProviders, validateProviderTest, validateSettings, validateTemplateState } from './contract'
import type {
  GuideClient,
  ProviderId,
  ProvidersResponse,
  ProviderTestRequest,
  ProviderTestResult,
  Settings,
  SettingsPatch,
  Template,
  TemplateState,
} from './types'

export interface HttpGuideClientOptions {
  baseUrl?: string
  fetch?: FetchLike
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }
const enc = encodeURIComponent

/** providers / 设置 / 学科模板的 HTTP 客户端；所有成功响应按契约校验（v0.2 不再调用 /guides） */
export class HttpGuideClient implements GuideClient {
  readonly kind = 'http' as const
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike

  constructor(opts: HttpGuideClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? ''
    this.fetchImpl = opts.fetch ?? ((...args) => globalThis.fetch(...args))
  }

  private async json<T>(path: string, validate: Validator, init?: RequestInit): Promise<T> {
    const res = await sendRequest(this.fetchImpl, this.baseUrl + path, path, init)
    return readJson<T>(res, path, validate, init?.signal)
  }

  listProviders(opts: { signal?: AbortSignal } = {}): Promise<ProvidersResponse> {
    return this.json('/api/providers', validateProviders, { signal: opts.signal })
  }

  testProvider(id: ProviderId, req: ProviderTestRequest): Promise<ProviderTestResult> {
    return this.json(`/api/providers/${enc(id)}/test`, validateProviderTest, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(req),
    })
  }

  async setProviderSecret(id: ProviderId, secret: string, variant?: string): Promise<void> {
    const path = `/api/providers/${enc(id)}/secret`
    await sendRequest(this.fetchImpl, this.baseUrl + path, path, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(variant ? { secret, variant } : { secret }),
    })
  }

  getSettings(opts: { signal?: AbortSignal } = {}): Promise<Settings> {
    return this.json('/api/settings', validateSettings, { signal: opts.signal })
  }

  updateSettings(patch: SettingsPatch): Promise<Settings> {
    return this.json('/api/settings', validateSettings, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(patch) })
  }

  getTemplate(paperId: string, opts: { signal?: AbortSignal } = {}): Promise<TemplateState> {
    return this.json(`/api/papers/${enc(paperId)}/template`, validateTemplateState, { signal: opts.signal })
  }

  setTemplate(paperId: string, template: Template | null): Promise<TemplateState> {
    return this.json(`/api/papers/${enc(paperId)}/template`, validateTemplateState, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ template }),
    })
  }
}
