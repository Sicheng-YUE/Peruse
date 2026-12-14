/**
 * 前端 API 类型，逐字段对齐 docs/spec/api.md（后端契约，f1/backend @ a87b46a）。
 * 契约由后端维护，前端只读；如需变更先找首席项目经理，不在此自行扩展字段。
 */

import type { AdaptiveWorkspacePlan, BlockLensEntry } from './adaptiveTypes'
import type {
  CardEventHandlers,
  CardKey,
  CardsAccepted,
  CardsView,
  CreateCards,
  EgressAckRequest,
  EgressLogItem,
  EgressPlan,
  MockDemoState,
  ModelUseV2,
  PaperV2,
  ReadingState,
  ReadingStatePatch,
  Structure,
} from './v02Types'

export type SourceType = 'pdf' | 'docx' | 'arxiv'
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed'

export interface ImportAccepted {
  paper_id: string
  task_id: string
}

export interface PaperMetadata {
  title: string
  authors: string[]
  year: number | null
  abstract: string | null
  original_filename: string | null
  source_url: string | null
  arxiv_id: string | null
  page_count: number | null
}

export interface Paper {
  id: string
  source_type: SourceType
  metadata: PaperMetadata
  status: TaskStatus
  task_id: string
  created_at: string
  updated_at: string
}

export interface PaperListResponse {
  items: Paper[]
}

/** 同步错误码（HTTP）与任务错误码（task.error / SSE error）。未知码按 message 原样展示。 */
export type ApiErrorCode =
  | 'INVALID_LAST_EVENT_ID'
  | 'FORBIDDEN_ORIGIN'
  | 'NOT_FOUND'
  | 'DOC_NOT_READY'
  | 'VIEWER_NOT_READY'
  | 'TASK_NOT_RETRYABLE'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_REQUEST'
  | 'INVALID_ARXIV_ID'
  | 'INTERNAL_ERROR'
  | 'PDF_ENCRYPTED'
  | 'ARXIV_NOT_FOUND'
  | 'ARXIV_RATE_LIMITED'
  | 'ARXIV_FETCH_FAILED'
  | 'WORD_CONVERSION_FAILED'
  | 'PARSE_FAILED'
  /** 前端自用：fetch 本身失败（后端未启动、断网） */
  | 'NETWORK_ERROR'
  /**
   * viewer.pdf 不可满足的 Range：契约 416 + VIEWER_RANGE_NOT_SATISFIABLE（cleanup/backend a0cf11d）。
   * pdfjs 只拿得到状态码，前端在整文件回退后仍 416 时用同一个码展示。
   */
  | 'VIEWER_RANGE_NOT_SATISFIABLE'
  /** 前端自用：成功响应的 JSON 不符合 docs/spec/api.md（前后端版本不一致等） */
  | 'INVALID_RESPONSE'
  /** 前端自用：pdfjs 的 CMap / 标准字体 / wasm 资源加载失败 */
  | 'PDF_RESOURCE_FAILED'

export interface ApiError {
  code: ApiErrorCode | (string & {})
  message: string
  retryable: boolean
}

export interface ApiErrorEnvelope {
  error: ApiError
}

export type BlockType = 'heading' | 'paragraph' | 'equation' | 'table' | 'figure' | 'caption'

/** [x0, y0, x1, y1]，0–1，原点为页面可见区域左上角，x 向右、y 向下 */
export type BBox = [number, number, number, number]

export interface PaperBlock {
  block_id: string
  type: BlockType
  /** 从根到当前所属章节的 heading block_id；标题自身 ID 是最后一项；首个标题前的正文为 [] */
  section_path: string[]
  /** 标题为从 1 开始的层级，其余块为 null */
  heading_level: number | null
  markdown_latex: string
  /** 从 1 开始，预览 PDF 中的真实页码；跨页块为最早的来源页 */
  page: number | null
  /**
   * 可选（契约 9e75f43）：PDF/arXiv 跨页块的最晚来源页，从 1 开始，大于 page、不超过预览页数，此时 bbox 为 null。
   * 单页块、起止页不可确定的块和旧解析结果省略该字段。跳页一律用 page。
   */
  page_end?: number
  bbox: BBox | null
}

export interface NormalizedPaperDoc {
  schema_version: 1 | 2
  paper_id: string
  source_type: SourceType
  metadata: PaperMetadata
  viewer_asset: { url: string; media_type: 'application/pdf' }
  blocks: PaperBlock[]
}

export type KnownTaskPhase =
  | 'queued'
  | 'fetch_metadata'
  | 'download_pdf'
  | 'convert_preview'
  | 'publish_viewer'
  | 'parse'
  | 'formula_enrichment'
  | 'save'
export type TaskPhase = KnownTaskPhase | (string & {})

export interface TaskProgress {
  phase: TaskPhase
  message: string
}

export interface Task {
  id: string
  paper_id: string
  status: TaskStatus
  progress: TaskProgress
  error: ApiError | null
  last_event_id: number
  created_at: string
  updated_at: string
}

/** SSE 事件；id 为任务内从 1 开始严格递增的整数 */
export type TaskEvent =
  | {
      type: 'progress'
      id: number | null
      data: { task_id: string; paper_id: string; status: 'queued' | 'running'; progress: TaskProgress }
    }
  | {
      type: 'structure_updated'
      id: number | null
      data: { task_id: string; paper_id: string; doc_version: string; structure_version: number }
    }
  | { type: 'done'; id: number | null; data: { task_id: string; paper_id: string; status: 'succeeded' } }
  | { type: 'error'; id: number | null; data: { task_id: string; paper_id: string; status: 'failed'; error: ApiError } }

export interface TaskEventHandlers {
  onEvent: (event: TaskEvent) => void
  /**
   * 流结束且没有收到终态事件（如服务端返回 204 表示终态已读完、或连接不可恢复）。
   * 调用方应 GET 任务确认最终状态。
   */
  onStreamClosed?: () => void
  /** 事件数据不符合契约等不可恢复的流错误；订阅已关闭 */
  onError?: (error: ApiError) => void
}

export type Unsubscribe = () => void

export interface SubscribeOptions {
  /**
   * 已处理到的事件 ID（通常取 GET 任务得到的 last_event_id）。原生 EventSource 首次连接不能带
   * Last-Event-ID 请求头，服务端会从头重放；客户端据此丢弃 id ≤ afterEventId 的事件（契约「任务与 SSE」）。
   */
  afterEventId?: number
}

/** GET 请求的选项：组件卸载或切换时用 signal 取消，取消后 Promise 以 AbortError 拒绝 */
export interface RequestOptions {
  signal?: AbortSignal
  /** @internal 仅 MockApiClient 区分 v0.2 书架夹具与 v0.1 兼容测试 */
  v02?: boolean
}

/** 指定实际待发送的模型（api-v02 §9：GET /egress 的 provider/variant/model/action 参数） */
export interface EgressTarget {
  provider?: string
  variant?: string
  model?: string
  /** 仅 use=selection_qa 时有效（如 my_direction） */
  action?: string
}

export interface ApiClient {
  readonly kind: 'http' | 'mock'
  listPapers(opts?: RequestOptions): Promise<PaperV2[]>
  getPaper(id: string, opts?: RequestOptions): Promise<PaperV2 | Paper>
  getPaperDoc(id: string, opts?: RequestOptions): Promise<NormalizedPaperDoc>
  uploadPaper(file: File): Promise<ImportAccepted>
  importArxiv(identifier: string): Promise<ImportAccepted>
  getTask(id: string, opts?: RequestOptions): Promise<Task>
  retryTask(taskId: string): Promise<ImportAccepted>
  subscribeTask(taskId: string, handlers: TaskEventHandlers, opts?: SubscribeOptions): Unsubscribe
  /** 供 pdfjs 加载的预览 PDF 地址（相对 URL） */
  viewerPdfUrl(paperId: string): string
  /** v0.2 结构、卡片、阅读位置与发送计划（api-v02.md） */
  getPaperStructure?(paperId: string, opts?: RequestOptions): Promise<Structure>
  getPaperAdaptive?(paperId: string, opts?: RequestOptions): Promise<AdaptiveWorkspacePlan>
  enhancePaperAdaptive?(paperId: string): Promise<AdaptiveWorkspacePlan>
  explainAdaptiveBlock?(paperId: string, blockId: string): Promise<BlockLensEntry>
  getPaperCards?(
    paperId: string,
    opts?: RequestOptions & { lang?: 'zh' | 'en'; perspective?: 'profile' | 'generic' },
  ): Promise<CardsView>
  createPaperCards?(paperId: string, req?: CreateCards): Promise<CardsAccepted | CardsView>
  subscribePaperCards?(
    paperId: string,
    taskId: string,
    handlers: CardEventHandlers,
    opts?: SubscribeOptions,
  ): Unsubscribe
  cancelCardTask?(taskId: string, card?: CardKey): Promise<ImportAccepted>
  acknowledgeEgress?(req: EgressAckRequest): Promise<void>
  revokeEgressAck?(req: EgressAckRequest): Promise<void>
  getGlobalEgressPlan?(
    use?: 'profile_extract',
    opts?: RequestOptions & EgressTarget,
  ): Promise<EgressPlan>
  updatePaperMetadata?(
    paperId: string,
    patch: { title?: string; authors?: string[]; year?: number | null },
  ): Promise<PaperV2>
  deletePaper?(paperId: string): Promise<void>
  exportPaper?(
    paperId: string,
    format?: 'markdown' | 'paperlibrary',
  ): Promise<
    | { format: 'markdown'; filename: string; content: string }
    | { format: 'paperlibrary'; folder: string; meta_yaml: string; notes_md: string }
  >
  getReadingState?(paperId: string, opts?: RequestOptions): Promise<ReadingState>
  updateReadingState?(paperId: string, patch: ReadingStatePatch): Promise<ReadingState>
  beaconReadingState?(paperId: string, patch: ReadingStatePatch): boolean
  getEgressPlan?(
    paperId: string,
    use?: ModelUseV2,
    card?: CardKey,
    opts?: RequestOptions & EgressTarget,
  ): Promise<EgressPlan>
  getEgressLog?(limit?: number, opts?: RequestOptions): Promise<EgressLogItem[]>
  /** 仅 mock 模式提供：预览页图地址与异常态切换 */
  getMockPageImages?(paperId: string): string[]
  setMockDemoState?(state: MockDemoState): void
}
