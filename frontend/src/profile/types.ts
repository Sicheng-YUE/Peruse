/**
 * F4-a 研究画像类型，逐字段对齐 docs/spec/api-f4.md（f4/backend @ 21cd030）。
 * 契约由后端维护，前端只读；页面只依赖 ProfileClient 接口。
 */
import type { RequestOptions } from '../api/types'

export type ProfileSource = 'manual' | 'cv' | 'own_paper' | 'paperlibrary'
export const PROFILE_SOURCES: ProfileSource[] = ['manual', 'cv', 'own_paper', 'paperlibrary']

/** 列表型字段 */
export type ListField = 'primary_domains' | 'interest_topics' | 'familiar_background' | 'reference_anchors' | 'focus_dimensions'
export const LIST_FIELDS: ListField[] = ['primary_domains', 'interest_topics', 'familiar_background', 'reference_anchors', 'focus_dimensions']

/** 单值字段 */
export type SingleField = 'persona_level' | 'current_project_brief'
export const SINGLE_FIELDS: SingleField[] = ['persona_level', 'current_project_brief']

export type ProfileField = ListField | SingleField
/** 契约字段顺序 */
export const PROFILE_FIELDS: ProfileField[] = [
  'persona_level',
  'primary_domains',
  'interest_topics',
  'current_project_brief',
  'familiar_background',
  'reference_anchors',
  'focus_dimensions',
]

export interface ProfileItem {
  id: string
  value: string
  source: ProfileSource
  pinned: boolean
  hidden: boolean
}

export interface ResearchProfile {
  id: string
  name: string
  persona_level: ProfileItem | null
  primary_domains: ProfileItem[]
  interest_topics: ProfileItem[]
  current_project_brief: ProfileItem | null
  familiar_background: ProfileItem[]
  reference_anchors: ProfileItem[]
  focus_dimensions: ProfileItem[]
  hidden_sources: ProfileSource[]
  revision: number
  created_at: string
  updated_at: string
}

export interface ProfileList {
  items: ResearchProfile[]
  active_profile_id: string | null
}

/** 无 id 即新建手写条目（默认 pinned: true、hidden: false）；有 id 保留原条目，文本变化视为手写修改 */
export interface EditableItem {
  id?: string
  value: string
  pinned?: boolean
  hidden?: boolean
}

export interface EditableFields {
  persona_level?: EditableItem | null
  primary_domains?: EditableItem[]
  interest_topics?: EditableItem[]
  current_project_brief?: EditableItem | null
  familiar_background?: EditableItem[]
  reference_anchors?: EditableItem[]
  focus_dimensions?: EditableItem[]
}

export type CreateProfile = EditableFields & { name: string }
export type UpdateProfile = EditableFields & {
  revision: number
  name?: string
  hidden_sources?: ProfileSource[]
}

export type CandidateAction = 'add' | 'replace' | 'skip'
export type CandidateReason = 'duplicate' | 'protected'

export interface EvidenceSource {
  kind: 'paper' | 'tag'
  label: string
}

export interface Evidence {
  label: string
  page: number | null
  count?: number
  sources?: EvidenceSource[]
}

export interface Candidate {
  id: string
  field: ProfileField
  value: string
  source: ProfileSource
  action: CandidateAction
  existing_item_id: string | null
  reason: CandidateReason | null
  evidence: Evidence | null
}

export type ImportChannel = 'text' | 'document' | 'paperlibrary'

export interface CandidateBatch {
  id: string
  profile_id: string
  profile_revision: number
  channel: ImportChannel
  created_at: string
  expires_at: string
  candidates: Candidate[]
  notice: string | null
}

export interface MergeRequest {
  batch_id: string
  revision: number
  candidate_ids: string[]
}

export type DocumentKind = 'cv' | 'own_paper' | 'proposal'

export interface ProfileClient {
  readonly kind: 'http' | 'mock'
  listProfiles(opts?: RequestOptions): Promise<ProfileList>
  getProfile(id: string, opts?: RequestOptions): Promise<ResearchProfile>
  createProfile(body: CreateProfile): Promise<ResearchProfile>
  updateProfile(id: string, body: UpdateProfile): Promise<ResearchProfile>
  deleteProfile(id: string): Promise<void>
  setActiveProfile(id: string): Promise<{ active_profile_id: string | null }>
  importText(id: string, text: string, opts?: RequestOptions): Promise<CandidateBatch>
  importDocument(id: string, file: File, kind: DocumentKind, opts?: RequestOptions): Promise<CandidateBatch>
  importPaperLibrary(id: string, deep: boolean, opts?: RequestOptions): Promise<CandidateBatch>
  merge(id: string, body: MergeRequest): Promise<ResearchProfile>
}
