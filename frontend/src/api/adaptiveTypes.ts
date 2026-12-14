/** Peruse 2.1 自适应视觉工作台（论文级路由 + 段落级随读变身）类型定义 */

export type PaperArchetypeId =
  | 'math_arch'
  | 'benchmark_empirical'
  | 'clinical_corpus'
  | 'system_ablation'
  | 'survey_opinion'

export type AdaptiveWidgetId =
  | 'equation_lab'
  | 'metric_gap'
  | 'slope_chart'
  | 'failure_anatomy'
  | 'ablation_lab'
  | 'clinical_cohort'
  | 'taxonomy_debate'
  | 'modules'
  | 'symbols'

export interface AdaptiveTabSpec {
  id: AdaptiveWidgetId
  emoji: string
  label: string
  badge?: string | null
  reason: string
  has_data?: boolean
}

export interface EquationTokenSpec {
  token: string
  role: string
  plain: string
  shape?: string | null
  highlight?: boolean
}

export interface EquationSliderSpec {
  label: string
  param_name: string
  min: number
  max: number
  step: number
  default: number
  formula_kind: string
}

export interface EquationLabEntry {
  equation_id: string
  anchor_block_id: string
  page?: number | null
  title: string
  latex: string
  beginner_analogy: string
  tokens: EquationTokenSpec[]
  shape_flow: string[]
  slider?: EquationSliderSpec | null
}

export interface EquationLabPayload {
  headline: string
  beginner_tip: string
  equations: EquationLabEntry[]
}

export interface MetricGapRow {
  name: string
  metric_a: number
  metric_b: number
  note?: string
  anchor_block_id?: string
}

export interface MetricGapPayload {
  headline: string
  beginner_tip: string
  metric_a_label: string
  metric_b_label: string
  unit?: string
  source_label?: string
  anchor_block_id?: string
  rows: MetricGapRow[]
}

export interface SlopeSeriesItem {
  name: string
  values: [number, number, number]
  highlight?: boolean
  anchor_block_id?: string
}

export interface SlopeChartPayload {
  headline: string
  beginner_tip: string
  stages: [string, string, string]
  source_label?: string
  anchor_block_id?: string
  series: SlopeSeriesItem[]
}

export interface FailureAnatomyItem {
  title: string
  severity: number
  badge: string
  plain: string
  advice?: string
  anchor_block_id?: string
}

export interface FailureAnatomyPayload {
  headline: string
  beginner_tip: string
  items: FailureAnatomyItem[]
}

export interface AblationVariant {
  id: string
  name: string
  group?: string
  summary: string
  metrics: Array<{ label: string; value: string }>
  anchor_block_id?: string
}

export interface AblationLabPayload {
  headline: string
  beginner_tip: string
  source_label?: string
  anchor_block_id?: string
  variants: AblationVariant[]
}

export interface ClinicalCohortPayload {
  headline: string
  beginner_tip: string
  funnel_steps: Array<{
    stage: string
    detail: string
    badge?: string
    anchor_block_id?: string
  }>
  readiness_checks: Array<{
    label: string
    status: 'ok' | 'warn'
    value: string
  }>
}

export interface TaxonomyDebatePayload {
  headline: string
  beginner_tip: string
  branches: Array<{
    id: string
    title: string
    summary: string
    pro: string
    con: string
    anchor_block_id?: string
  }>
  author_claim: string
  counter_boundary: string
}

export interface SectionLensEntry {
  emoji: string
  beginner_takeaway: string
  deep_insight: string
  lens_hint?: 'formula' | 'table' | 'figure' | 'failure' | 'method' | 'overview'
  key_terms?: Array<{ term: string; plain: string }>
}

export interface FigureLensEntry {
  title_zh: string
  beginner_takeaway: string
  what_to_look_for: string[]
  deep_note?: string
}

export interface TableLensEntry {
  title_zh: string
  beginner_takeaway: string
  key_finding?: string
  deep_note?: string
}

export interface BlockLensEntry {
  block_id: string
  kind: 'paragraph' | 'figure' | 'table' | 'equation'
  title_zh: string
  beginner_takeaway: string
  deep_insight?: string
  what_to_look_for?: string[]
  key_terms?: Array<{ term: string; plain: string }>
}

export interface AdaptiveWorkspacePlan {
  version: number
  paper_id: string
  doc_version: string
  source: 'ai' | 'heuristic'
  model_label?: string | null
  archetype: {
    id: PaperArchetypeId
    emoji: string
    label: string
    tagline: string
    beginner_analogy: string
    rationale: string
    fingerprint: {
      equations: number
      tables: number
      figures: number
      symbols: number
      sections: number
    }
  }
  recommended_tabs: AdaptiveTabSpec[]
  hidden_tabs: AdaptiveTabSpec[]
  widgets: {
    equation_lab?: EquationLabPayload
    metric_gap?: MetricGapPayload
    slope_chart?: SlopeChartPayload
    failure_anatomy?: FailureAnatomyPayload
    ablation_lab?: AblationLabPayload
    clinical_cohort?: ClinicalCohortPayload
    taxonomy_debate?: TaxonomyDebatePayload
  }
  section_lenses: Record<string, SectionLensEntry>
  figure_lenses?: Record<string, FigureLensEntry>
  table_lenses?: Record<string, TableLensEntry>
  block_lenses?: Record<string, BlockLensEntry>
}
