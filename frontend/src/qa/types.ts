/**
 * F3「原文联动与划词追问」前端类型，逐字段对齐 docs/spec/api-f3.md（f3/backend @ f814cb1）。
 * 契约由后端维护，前端只读；如需变更先找首席项目经理，不在此自行扩展字段。
 */
import type { ApiError, BBox, RequestOptions, SubscribeOptions, TaskStatus, Unsubscribe } from '../api/types'
import type { Lang, RetryAccepted } from '../guide/types'

export type AskAction = 'explain' | 'translate' | 'followup' | 'my_direction' | 'explain_zh' | 'explain_en'

export interface AskSelection {
  /** 选区来源：排版原文（text）或 PDF 原版（pdf），省略视为 pdf（api-v02 §8.2） */
  source?: 'pdf' | 'text'
  /** 从 1 开始的预览 PDF 页码，与 PaperBlock.page 同一计数；text 模式可为 null */
  page: number | null
  /** 用户选中的纯文本，去掉首尾空白后 1..4000 字符 */
  text: string
  /** 最多 64 个选区矩形；text 模式为 [] */
  rects: BBox[]
  /** 仅 text 模式：选区起止块之间的 role=body 块，阅读顺序，1–8 个 */
  block_ids?: string[]
}

export interface AskRequest {
  action: AskAction
  selection: AskSelection
  /** 仅 followup 使用，1..2000 字符 */
  question?: string
  /** 仅 followup 与 my_direction 决定回答语言 */
  lang?: Lang
  /** 省略时新建线程 */
  thread_id?: string
}

export interface AskAccepted {
  paper_id: string
  task_id: string
  thread_id: string
  user_message_id: string
  assistant_message_id: string
}

export type AskPhase = 'queued' | 'map' | 'generate' | 'save'

export interface AskTask {
  id: string
  paper_id: string
  kind: 'ask'
  status: TaskStatus
  progress: { phase: AskPhase; message: string }
  error: ApiError | null
  last_event_id: number
  created_at: string
  updated_at: string
}

export type AskMessageStatus = 'complete' | 'pending' | 'running' | 'succeeded' | 'failed'

export interface StoredSelection extends AskSelection {
  /** 阅读顺序，已去重 */
  mapped_block_ids: string[]
  /** blocks 表示至少命中一个 block，text 表示映射失败 */
  mapping: 'blocks' | 'text'
}

export interface AskMessage {
  id: string
  thread_id: string
  role: 'user' | 'assistant'
  status: AskMessageStatus
  action: AskAction
  /** 该轮实际使用的回答语言 */
  lang: Lang
  /** 仅 user 且 action=followup 时非空 */
  question: string | null
  /** 仅 user 消息 */
  selection: StoredSelection | null
  /** 仅 assistant 消息；Markdown */
  content: string | null
  /** 仅 assistant 消息；NormalizedPaperDoc 的 block_id */
  anchors: string[]
  /** 仅 assistant 消息；命中表格单元格的 cell_id（api-v02 §8.2） */
  cell_anchors?: string[]
  /** 校验时丢弃的不存在、重复或非法锚点数 */
  discarded_anchor_count: number
  error: ApiError | null
  /** 仅 assistant 消息 */
  task_id: string | null
  created_at: string
  updated_at: string
}

export interface AskThread {
  id: string
  paper_id: string
  title: string
  created_at: string
  updated_at: string
  messages: AskMessage[]
}

export interface AskThreadList {
  paper_id: string
  items: AskThread[]
}

interface EvBase {
  task_id: string
  paper_id: string
  thread_id: string
  message_id: string
}

export type AskEvent =
  | {
      type: 'progress'
      id: number | null
      data: EvBase & { status: 'queued' | 'running'; progress: { phase: AskPhase; message: string }; action: AskAction }
    }
  | { type: 'thinking'; id: number | null; data: EvBase & { attempt: number; delta: string } }
  | { type: 'answer_delta'; id: number | null; data: EvBase & { attempt: number; delta: string } }
  | { type: 'done'; id: number | null; data: EvBase & { status: 'succeeded' } }
  | { type: 'error'; id: number | null; data: EvBase & { status: 'failed'; error: ApiError } }

export interface AskEventHandlers {
  onEvent: (event: AskEvent) => void
  /** 流结束但未收到终态（204 或连接断开）：调用方 GET 任务确认并用最后消费事件 ID 重连 */
  onStreamClosed?: () => void
  onError?: (error: ApiError) => void
}

export interface QaClient {
  readonly kind: 'http' | 'mock'
  ask(paperId: string, req: AskRequest): Promise<AskAccepted>
  listThreads(paperId: string, opts?: RequestOptions): Promise<AskThreadList>
  getAskTask(taskId: string, opts?: RequestOptions): Promise<AskTask>
  retryTask(taskId: string): Promise<RetryAccepted>
  subscribeAskTask(taskId: string, handlers: AskEventHandlers, opts?: SubscribeOptions): Unsubscribe
}
