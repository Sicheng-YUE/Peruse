import type { ApiError } from '../api/types'

export type NoticeTone = 'error' | 'warning'

/** 暂时性/需等待的情况用 warning，其余用 error */
const WARNING_CODES = new Set(['ARXIV_RATE_LIMITED', 'VIEWER_NOT_READY', 'DOC_NOT_READY', 'TASK_NOT_RETRYABLE', 'PDF_RESOURCE_FAILED',
  // F2：等待或用户主动的情况
  'PROVIDER_NOT_CONFIGURED', 'PROVIDER_RATE_LIMITED', 'GUIDE_CANCELLED', 'TASK_NOT_CANCELLABLE'])

export function toneForError(err: ApiError): NoticeTone {
  return WARNING_CODES.has(err.code) ? 'warning' : 'error'
}
