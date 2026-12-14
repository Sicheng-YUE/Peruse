/**
 * 模型与设置的前端类型：providers、设置、学科模板，对齐 docs/spec/api-f2.md 与 api-v02.md §3.5（SettingsV2）。
 * 契约由后端维护，前端只读；如需变更先找首席项目经理，不在此自行扩展字段。
 * v0.1 的三遍导览内容类型与 /guides 客户端方法已在 v0.2 删除。
 */

// ---------- 模型与设置 ----------

export type Lang = 'zh' | 'en'
/** 前端视图语言：中英对照由前端分别取 zh 与 en，按条目 ID 对齐渲染 */
export type ViewLang = Lang | 'bilingual'
export type ProviderId = 'deepseek' | 'qwen' | 'kimi' | 'custom' | 'ollama'

export interface ProviderVariant {
  id: string
  name: string
  enabled: boolean
  secret_set: boolean
  /** Q1 部署开关：允许在设置界面写入该区域的密钥 */
  secret_write_enabled: boolean
}

export interface ProviderModel {
  id: string
  name: string
  reasoning: boolean
  thinking_toggle: boolean
  json_object: boolean
  context_window: number | null
}

export interface Provider {
  id: ProviderId
  name: string
  enabled: boolean
  requires_secret: boolean
  variants: ProviderVariant[]
  models: ProviderModel[]
}

export interface ProvidersResponse {
  items: Provider[]
}

export interface ProviderTestRequest {
  model?: string
  variant?: string
  thinking?: boolean
}

export interface ProviderTestResult {
  provider: string
  model: string
  variant: string
  latency_ms: number
}

/** 契约 ModelChoice：完整的 provider + 区域 + 模型 */
export interface ContractModelChoice {
  provider: ProviderId
  variant: string
  model: string
}
/** v0.2 的四种模型用途（api-v02 §3.5）；旧用途 pass1|pass2|pass3 只作后端的兼容输入 */
export type ModelUse = 'cards' | 'relevance' | 'selection_qa' | 'profile_extract'

export const MODEL_USES: readonly ModelUse[] = ['cards', 'relevance', 'selection_qa', 'profile_extract']

export interface EgressAckEntry {
  acknowledged_at: string
  scopes: ('paper' | 'profile')[]
}

export interface Settings {
  provider: ProviderId
  variant: string
  model: string
  /** 默认模型思考开关；不支持切换的模型为默认能力值 */
  thinking?: boolean | null
  lang: Lang
  bilingual: 'on_demand' | 'pre_generate'
  collapse_math: boolean
  /** 按用途指定模型；null 继承全局默认 */
  models_by_use: Record<ModelUse, ContractModelChoice | null>
  /** 每个 provider 首次确认后，打开新论文是否自动生成 AI 导读（默认 true） */
  auto_generate: boolean
  /** 思考 token 预算；null 用后端默认预留 */
  thinking_budget: number | null
  /** 已确认发送的目的地，键为 "provider:variant" */
  egress_ack: Record<string, EgressAckEntry>
}
/** 省略的字段保持原值；models_by_use 里单项 null 恢复继承，整体 null 清除全部覆盖 */
export type SettingsPatch = Partial<Omit<Settings, 'models_by_use' | 'egress_ack'>> & {
  models_by_use?: Partial<Record<ModelUse, ContractModelChoice | null>> | null
}

// ---------- 模板 ----------

export type Template = 'cs_ai' | 'empirical_med_bio' | 'theory'

export interface TemplateState {
  template: Template | null
  auto: Template | null
  override: Template | null
  /** 自动识别置信度 0–1 */
  confidence: number | null
}

// ---------- 任务 ----------

/** 重试被接受（POST /api/tasks/{id}/retry）；划词问答与导入共用 */
export interface RetryAccepted {
  paper_id: string
  task_id: string
}

// ---------- 客户端 ----------

/**
 * 模型配置客户端：providers、密钥只写、测通、设置、学科模板。
 * v0.1 的三遍导览（/guides）在 v0.2 冻结，前端不再调用，对应方法已删除。
 */
export interface GuideClient {
  readonly kind: 'http' | 'mock'
  listProviders(opts?: { signal?: AbortSignal }): Promise<ProvidersResponse>
  testProvider(id: ProviderId, req: ProviderTestRequest): Promise<ProviderTestResult>
  /** 只写不读：204；部署开关关闭时 403 SECRET_WRITE_DISABLED */
  setProviderSecret(id: ProviderId, secret: string, variant?: string): Promise<void>
  getSettings(opts?: { signal?: AbortSignal }): Promise<Settings>
  updateSettings(patch: SettingsPatch): Promise<Settings>
  getTemplate(paperId: string, opts?: { signal?: AbortSignal }): Promise<TemplateState>
  setTemplate(paperId: string, template: Template | null): Promise<TemplateState>
}
