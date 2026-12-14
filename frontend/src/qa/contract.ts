/**
 * F3「局部问答」响应与 SSE 事件契约校验，逐字段对齐 docs/spec/api-f3.md（f3/backend @ f814cb1）。
 */
import { validateApiError } from '../api/contract'

const ACTIONS = new Set(['explain', 'translate', 'explain_zh', 'explain_en', 'my_direction', 'followup'])
const SOURCES = new Set(['pdf', 'text'])
const LANGS = new Set(['zh', 'en'])
const PHASES = new Set(['queued', 'map', 'generate', 'save'])
const TASK_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed'])
const MSG_STATUSES = new Set(['complete', 'pending', 'running', 'succeeded', 'failed'])
const ROLES = new Set(['user', 'assistant'])
const MAPPINGS = new Set(['blocks', 'text'])
export const ASK_EVENT_TYPES = ['progress', 'thinking', 'answer_delta', 'done', 'error'] as const

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function validateBBox(v: unknown, path: string, out: string[]): void {
  if (!Array.isArray(v) || v.length !== 4 || !v.every(isNum)) {
    out.push(`${path} 应为 4 元素数字数组`)
    return
  }
  const [x0, y0, x1, y1] = v
  if (x0 < 0 || x1 > 1 || x0 >= x1 || y0 < 0 || y1 > 1 || y0 >= y1) {
    out.push(`${path} 坐标范围不合法`)
  }
}

function validateStoredSelection(v: unknown, path: string, out: string[]): void {
  if (v === null) return
  if (!isObj(v)) {
    out.push(`${path} 应为对象或 null`)
    return
  }
  if (v.source !== undefined && (!isStr(v.source) || !SOURCES.has(v.source))) {
    out.push(`${path}.source 应为 pdf 或 text`)
  }
  const isTextSource = v.source === 'text'
  if (isTextSource) {
    if (v.page !== null && (!Number.isInteger(v.page) || (v.page as number) < 1)) {
      out.push(`${path}.page 应为 null 或 >= 1 的整数`)
    }
  } else if (!Number.isInteger(v.page) || (v.page as number) < 1) {
    out.push(`${path}.page 应为 >= 1 的整数`)
  }
  if (!isStr(v.text) || !v.text.trim()) out.push(`${path}.text 应为非空字符串`)
  if (!Array.isArray(v.rects)) out.push(`${path}.rects 应为数组`)
  else v.rects.forEach((r, i) => validateBBox(r, `${path}.rects[${i}]`, out))
  if (v.block_ids !== undefined && (!Array.isArray(v.block_ids) || !v.block_ids.every(isStr))) {
    out.push(`${path}.block_ids 应为字符串数组`)
  }
  if (!Array.isArray(v.mapped_block_ids) || !v.mapped_block_ids.every(isStr)) {
    out.push(`${path}.mapped_block_ids 应为字符串数组`)
  }
  if (!isStr(v.mapping) || !MAPPINGS.has(v.mapping)) out.push(`${path}.mapping 应为 blocks 或 text`)
}

export function validateAskAccepted(v: unknown): string[] {
  if (!isObj(v)) return ['应为 JSON 对象']
  const out: string[] = []
  if (!isStr(v.paper_id) || !v.paper_id) out.push('paper_id 应为非空字符串')
  if (!isStr(v.task_id) || !v.task_id) out.push('task_id 应为非空字符串')
  if (!isStr(v.thread_id) || !v.thread_id) out.push('thread_id 应为非空字符串')
  if (!isStr(v.user_message_id) || !v.user_message_id) out.push('user_message_id 应为非空字符串')
  if (!isStr(v.assistant_message_id) || !v.assistant_message_id) out.push('assistant_message_id 应为非空字符串')
  return out
}

function validateAskMessage(v: unknown, path: string, out: string[]): void {
  if (!isObj(v)) {
    out.push(`${path} 应为对象`)
    return
  }
  if (!isStr(v.id) || !v.id) out.push(`${path}.id 应为非空字符串`)
  if (!isStr(v.thread_id) || !v.thread_id) out.push(`${path}.thread_id 应为非空字符串`)
  if (!isStr(v.role) || !ROLES.has(v.role)) out.push(`${path}.role 应为 user 或 assistant`)
  if (!isStr(v.status) || !MSG_STATUSES.has(v.status)) out.push(`${path}.status 枚举无效`)
  if (!isStr(v.action) || !ACTIONS.has(v.action)) out.push(`${path}.action 枚举无效`)
  if (!isStr(v.lang) || !LANGS.has(v.lang)) out.push(`${path}.lang 应为 zh 或 en`)
  if (v.question !== null && !isStr(v.question)) out.push(`${path}.question 应为字符串或 null`)
  validateStoredSelection(v.selection, `${path}.selection`, out)
  if (v.content !== null && !isStr(v.content)) out.push(`${path}.content 应为字符串或 null`)
  if (!Array.isArray(v.anchors) || !v.anchors.every(isStr)) out.push(`${path}.anchors 应为字符串数组`)
  if (v.cell_anchors !== undefined && (!Array.isArray(v.cell_anchors) || !v.cell_anchors.every(isStr))) {
    out.push(`${path}.cell_anchors 应为字符串数组`)
  }
  if (!Number.isInteger(v.discarded_anchor_count) || (v.discarded_anchor_count as number) < 0) {
    out.push(`${path}.discarded_anchor_count 应为非负整数`)
  }
  if (v.error !== null) out.push(...validateApiError(v.error).map((e) => `${path}.error.${e}`))
  if (v.task_id !== null && !isStr(v.task_id)) out.push(`${path}.task_id 应为字符串或 null`)
  if (!isStr(v.created_at)) out.push(`${path}.created_at 应为字符串`)
  if (!isStr(v.updated_at)) out.push(`${path}.updated_at 应为字符串`)
}

export function validateAskThreadList(v: unknown): string[] {
  if (!isObj(v)) return ['应为 JSON 对象']
  const out: string[] = []
  if (!isStr(v.paper_id) || !v.paper_id) out.push('paper_id 应为非空字符串')
  if (!Array.isArray(v.items)) {
    out.push('items 应为数组')
    return out
  }
  v.items.forEach((item, i) => {
    const p = `items[${i}]`
    if (!isObj(item)) {
      out.push(`${p} 应为对象`)
      return
    }
    if (!isStr(item.id) || !item.id) out.push(`${p}.id 应为非空字符串`)
    if (!isStr(item.paper_id) || !item.paper_id) out.push(`${p}.paper_id 应为非空字符串`)
    if (!isStr(item.title)) out.push(`${p}.title 应为字符串`)
    if (!isStr(item.created_at)) out.push(`${p}.created_at 应为字符串`)
    if (!isStr(item.updated_at)) out.push(`${p}.updated_at 应为字符串`)
    if (!Array.isArray(item.messages)) out.push(`${p}.messages 应为数组`)
    else item.messages.forEach((m, j) => validateAskMessage(m, `${p}.messages[${j}]`, out))
  })
  return out
}

export function validateAskTask(v: unknown): string[] {
  if (!isObj(v)) return ['应为 JSON 对象']
  const out: string[] = []
  if (!isStr(v.id) || !v.id) out.push('id 应为非空字符串')
  if (!isStr(v.paper_id) || !v.paper_id) out.push('paper_id 应为非空字符串')
  if (v.kind !== 'ask') out.push('kind 应为 ask')
  if (!isStr(v.status) || !TASK_STATUSES.has(v.status)) out.push('status 枚举无效')
  if (!isObj(v.progress) || !isStr(v.progress.phase) || !PHASES.has(v.progress.phase) || !isStr(v.progress.message)) {
    out.push('progress 应含合法 phase 与 message')
  }
  if (v.error !== null) out.push(...validateApiError(v.error).map((e) => `error.${e}`))
  if (!Number.isInteger(v.last_event_id) || (v.last_event_id as number) < 0) out.push('last_event_id 应为非负整数')
  if (!isStr(v.created_at)) out.push('created_at 应为字符串')
  if (!isStr(v.updated_at)) out.push('updated_at 应为字符串')
  return out
}

export function validateAskEvent(type: string, data: unknown, expectedTaskId?: string): string[] {
  if (!isObj(data)) return ['data 应为 JSON 对象']
  const out: string[] = []
  if (!isStr(data.task_id) || !data.task_id) out.push('task_id 应为非空字符串')
  else if (expectedTaskId && data.task_id !== expectedTaskId) out.push(`task_id 不匹配（${data.task_id}）`)
  if (!isStr(data.paper_id) || !data.paper_id) out.push('paper_id 应为非空字符串')
  if (!isStr(data.thread_id) || !data.thread_id) out.push('thread_id 应为非空字符串')
  if (!isStr(data.message_id) || !data.message_id) out.push('message_id 应为非空字符串')
  switch (type) {
    case 'progress':
      if (data.status !== 'queued' && data.status !== 'running') out.push('progress.status 应为 queued 或 running')
      if (!isObj(data.progress) || !isStr(data.progress.phase) || !PHASES.has(data.progress.phase) || !isStr(data.progress.message)) {
        out.push('progress 字段不完整')
      }
      if (!isStr(data.action) || !ACTIONS.has(data.action)) out.push('progress.action 枚举无效')
      break
    case 'thinking':
    case 'answer_delta':
      if (!Number.isInteger(data.attempt) || (data.attempt as number) < 1) out.push(`${type}.attempt 应为 >= 1 的整数`)
      if (!isStr(data.delta)) out.push(`${type}.delta 应为字符串`)
      break
    case 'done':
      if (data.status !== 'succeeded') out.push('done.status 应为 succeeded')
      break
    case 'error':
      if (data.status !== 'failed') out.push('error.status 应为 failed')
      out.push(...validateApiError(data.error).map((e) => `error.${e}`))
      break
    default:
      out.push(`未知事件类型 ${type}`)
  }
  return out
}
