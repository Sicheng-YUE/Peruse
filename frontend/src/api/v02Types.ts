/**
 * Peruse v0.2 前端 API 类型，逐字段对齐 docs/spec/api-v02.md。
 */
import type { ApiError, BBox, Paper, PaperBlock } from './types'

export type BlockRole = 'body' | 'figure_label' | 'page_furniture'

export interface PaperBlockV2 extends PaperBlock {
  role: BlockRole
  figure_id: string | null
  table_id: string | null
}

export interface Crop {
  crop_id: string
  url: string
  page: number
  region: BBox
  width_px: number
  height_px: number
}

export interface Figure {
  figure_id: string
  number: string | null
  label: string | null
  caption: string | null
  caption_block_id: string | null
  block_ids: string[]
  subpanels?: { block_id: string; marker: string | null }[]
  page: number | null
  bbox: BBox | null
  label_block_ids: string[]
  mention_block_ids: string[]
  crop: Crop | null
  hero_score: number
}

export interface Cell {
  cell_id: string
  row: number
  col: number
  row_span: number
  col_span: number
  is_header: boolean
  text: string
  bold: boolean
  value: number | null
  value_kind: 'number' | 'percent' | 'scientific' | 'range' | 'text' | 'empty'
  pm: number | null
  exponent_flattened: boolean
  recovered_text: string | null
  row_header: string
  col_header: string
  bbox: BBox | null
}

export interface TableGrid {
  n_rows: number
  n_cols: number
  header_rows: number
  header_cols: number
  confidence: 'high' | 'low'
  cells: Cell[]
}

export interface Table {
  table_id: string
  number: string | null
  label: string | null
  caption: string | null
  block_id: string
  page: number | null
  bbox: BBox | null
  crop: Crop | null
  grid: TableGrid | null
}

export interface Equation {
  equation_id: string
  number: string | null
  latex: string | null
  decoded?: boolean
  page: number | null
  bbox: BBox | null
  crop: Crop | null
}

export interface SymbolCandidate {
  symbol_id: string
  latex: string
  flat: string
  occurrences: { block_id: string; kind: 'equation' | 'inline' }[]
}

export interface SectionUnit {
  section_id: string
  number: string | null
  title: string
  level: number
  page: number | null
  block_count: number
  word_count: number
  heat_unit: boolean
  in_appendix: boolean
}

export interface Structure {
  paper_id: string
  doc_version: string
  structure_schema: 1
  structure_version?: number
  figures: Figure[]
  tables: Table[]
  equations: Equation[]
  symbol_candidates: SymbolCandidate[]
  sections: SectionUnit[]
  hero_figure_id: string | null
  readable_block_count: number
}

// ---------- §2 卡片条目通用结构 ----------

export type Track = 'source' | 'personal'
export type Verification = 'verified' | 'anchored' | 'unverified'
export type Emphasis = 'none' | 'innovation' | 'caution'

export interface CardItem {
  id: string
  text: string
  track: Track
  anchors: string[]
  verification: Verification
  emphasis: Emphasis
  emphasis_reason: string | null
}

// ---------- §3 卡片生成引擎 ----------

export type CardKey = 'blueprint' | 'claims' | 'modules' | 'symbols' | 'relevance' | `hotspots:${string}`
export type CardLifecycleState = 'missing' | 'queued' | 'running' | 'ready' | 'stale' | 'failed' | 'unavailable'
export type ModelUseV2 = 'cards' | 'relevance' | 'selection_qa' | 'profile_extract'

export interface CardModelInfo {
  provider: string
  variant: string
  model: string
  thinking: boolean
}

export interface CardResult<T = unknown> {
  key: CardKey
  paper_id: string
  doc_version: string
  template: string
  lang: 'zh' | 'en'
  model: CardModelInfo | null
  profile_key: string | null
  created_at: string
  prefix: { applied: boolean; headings_only: string[] }
  discarded_anchor_count: number
  dropped_evidence_count: number
  content: T
}

export interface CardState<T = unknown> {
  key: CardKey
  state: CardLifecycleState
  task_id: string | null
  error: ApiError | null
  result: CardResult<T> | null
}

export interface CardsView {
  paper_id: string
  doc_version: string
  perspective: 'profile' | 'generic'
  auto_generate: boolean
  cards: Partial<Record<CardKey, CardState<unknown>>>
}

export interface CreateCards {
  cards?: CardKey[]
  lang?: 'zh' | 'en'
  perspective?: 'profile' | 'generic'
  regenerate?: boolean
  provider?: string
  variant?: string
  model?: string
  thinking?: boolean
}

export interface CardsAccepted {
  paper_id: string
  task_id: string
  cards: CardKey[]
}

export type CardProgressPhase = 'queued' | 'prefix' | 'generate' | 'validate' | 'save'

export type CardEvent =
  | {
      type: 'progress'
      id: number | null
      data: {
        task_id: string
        paper_id: string
        status: 'queued' | 'running'
        progress: { phase: CardProgressPhase; message: string }
        card?: CardKey
      }
    }
  | { type: 'card_started'; id: number | null; data: { task_id: string; paper_id: string; card: CardKey } }
  | { type: 'thinking'; id: number | null; data: { task_id: string; paper_id: string; card: CardKey; delta: string } }
  | {
      type: 'card_chunk'
      id: number | null
      data: { task_id: string; paper_id: string; card: CardKey; section: string; value: unknown }
    }
  | { type: 'card_done'; id: number | null; data: { task_id: string; paper_id: string; card: CardKey } }
  | { type: 'card_error'; id: number | null; data: { task_id: string; paper_id: string; card: CardKey; error: ApiError } }
  | { type: 'card_slow'; id: number | null; data: { task_id: string; paper_id: string; card: CardKey; elapsed_ms: number } }
  | { type: 'done'; id: number | null; data: { task_id: string; paper_id: string; status: 'succeeded' } }
  | { type: 'error'; id: number | null; data: { task_id: string; paper_id: string; status: 'failed'; error: ApiError } }

export interface CardEventHandlers {
  onEvent: (event: CardEvent) => void
  onStreamClosed?: () => void
  onError?: (error: ApiError) => void
}

export interface EgressAckRequest {
  provider: string
  variant: string
  scopes: ('paper' | 'profile')[]
}

export type MockDemoState = 'normal' | 'queued' | 'loading' | 'timeout'

// ---------- §4 热区 ----------

export interface HotspotModule {
  id: string
  title: string
  label_block_ids: string[]
  summary: CardItem
  inputs: string | null
  outputs: string | null
  equation_ids: string[]
  module_node_id: string | null
  region: BBox | null
  geometry: 'labels' | 'none'
}

export interface HotspotsContent {
  figure_id: string
  modules: HotspotModule[]
}

// ---------- §5 四段骨架 ----------

export type Evidence =
  | { kind: 'cell'; cell_id: string; quoted: string }
  | { kind: 'text'; block_id: string; quote: string }

export type ResolvedEvidence = Evidence & {
  ok: true
  display: string
  value: number | null
  table_id?: string
  row_header?: string
  col_header?: string
  page: number | null
  bbox: BBox | null
}

export interface KeyMetric {
  label: string
  evidence: ResolvedEvidence
}

export interface BlueprintStage {
  sentence: CardItem
  key_metric: KeyMetric | null
}

export interface BlueprintContent {
  tldr: CardItem
  hero_figure_id: string | null
  problem: BlueprintStage
  method: BlueprintStage
  result: BlueprintStage
  limitation: BlueprintStage & {
    items: (CardItem & { basis: 'acknowledged' | 'inferred' })[]
  }
}

// ---------- §6 宣称 × 证据 ----------

export interface ClaimComparison {
  role: 'ours' | 'baseline' | 'ablation'
  label: string
  evidence: Evidence
  resolved: ResolvedEvidence | null
}

export interface ClaimEntry {
  id: string
  claim: CardItem
  metric: { name: string; higher_is_better: boolean | null } | null
  comparisons: ClaimComparison[]
  bars: boolean
}

export interface ClaimsContent {
  claims: ClaimEntry[]
}

// ---------- §7 相关度、符号表、方法模块图 ----------

export interface RelevanceUnit {
  section_id: string
  level: 'must' | 'skim' | 'skip' | 'unrated'
  reason: CardItem | null
}

export interface RelevanceContent {
  basis: 'profile' | 'generic' | 'length'
  profile_name: string | null
  summary: CardItem | null
  units: RelevanceUnit[]
}

export interface SymbolEntry {
  id: string
  latex: string
  symbol_id: string | null
  name: string
  meaning: CardItem
  shape: string | null
  defined_in: string
}

export interface SymbolsContent {
  symbols: SymbolEntry[]
}

export interface ModuleNode {
  id: string
  title: string
  title_en: string | null
  inputs: string | null
  outputs: string | null
  mechanism: CardItem
  equation_ids: string[]
  repeat: string | null
}

export interface ModulesContent {
  nodes: ModuleNode[]
  edges: { from: string; to: string; label: string | null }[]
}

// ---------- §8 阅读位置 ----------

export interface ReadingState {
  paper_id: string
  doc_version: string | null
  view: 'panorama' | 'deepread'
  left_mode: 'text' | 'pdf'
  anchor: { block_id: string | null; page: number | null; offset: number } | null
  pdf: { page: number; zoom: number } | null
  progress: number
  max_block_index: number
  last_opened_at: string | null
  updated_at: string
}

export interface ReadingStatePatch {
  view?: 'panorama' | 'deepread'
  left_mode?: 'text' | 'pdf'
  anchor?: { block_id: string | null; page: number | null; offset: number } | null
  pdf?: { page: number; zoom: number } | null
  max_block_index?: number
  client_ts: number
}

// ---------- §9 发送提示与记录 ----------

export interface EgressDestination {
  provider: string
  variant: string
  provider_name: string
  region_label: string
  local: boolean
}

export interface EgressSendItem {
  what:
    | 'paper_full'
    | 'paper_core'
    | 'profile_summary'
    | 'selection'
    | 'thread_history'
    | 'question'
    | 'cell_index'
    | 'figure_labels'
  label: string
  approx_tokens: number
}

export interface EgressAlsoEntry {
  destination: EgressDestination | null
  model: string | null
  thinking: boolean
  acknowledged: boolean
  sends: EgressSendItem[]
}

export interface EgressPlan {
  destination: EgressDestination | null
  model: string | null
  thinking: boolean
  will_hit_cache: boolean
  acknowledged: boolean
  sends: EgressSendItem[]
  never_sends: string[]
  /** 批次中存在其他目的地时（如 relevance 使用不同 provider），各自列出计划（api-v02 §9） */
  also?: EgressAlsoEntry[]
}

/** 发送记录的用途：四种模型用途，外加连接测试与旧版导览（api-v02 §9） */
export type EgressLogUse = ModelUseV2 | 'guide' | 'connectivity_test'

export interface EgressLogItem {
  at: string
  /** 画像提取、连接测试没有关联论文时为 null */
  paper_id: string | null
  use: EgressLogUse
  card: CardKey | null
  provider: string
  variant: string
  model: string
  thinking: boolean
  input_tokens: number | null
  cache_hit_tokens: number | null
  output_tokens: number | null
  outcome: 'succeeded' | 'failed'
}

// ---------- §10 书架 ----------

export interface ShelfInfo {
  cover_url: string | null
  progress: number
  last_opened_at: string | null
  resume: { view: 'panorama' | 'deepread'; block_id: string | null; page: number | null } | null
  cards_ready: number
  cards_total: number
  tldr?: string | null
}

export interface PaperV2 extends Paper {
  viewer_ready: boolean
  shelf: ShelfInfo
}
