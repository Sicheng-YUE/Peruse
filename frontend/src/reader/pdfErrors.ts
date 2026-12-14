import type { ApiError } from '../api/types'

/** 动态加载 pdfjs 模块失败（chunk 丢失、离线刷新等） */
export const PDFJS_IMPORT_ERROR: ApiError = {
  code: 'INTERNAL_ERROR',
  message: 'PDF 渲染组件加载失败。',
  retryable: true,
}

/** pdfjs 主动取消渲染（缩放、卸载）时抛出，不算失败 */
export function isRenderCancelled(e: unknown): boolean {
  return (e as { name?: string })?.name === 'RenderingCancelledException'
}

export function httpStatusOf(e: unknown): number | null {
  const s = (e as { status?: unknown })?.status
  return typeof s === 'number' && s > 0 ? s : null
}

/** pdfjs 加载错误 → 契约错误码（HTTP 状态见 docs/spec/api.md viewer.pdf 一行） */
export function pdfLoadError(e: unknown): ApiError {
  const name = (e as { name?: string })?.name
  const status = httpStatusOf(e)
  if (name === 'PasswordException') {
    return { code: 'PDF_ENCRYPTED', message: '预览 PDF 需要密码，无法打开。', retryable: false }
  }
  if (status === 409) return { code: 'VIEWER_NOT_READY', message: '预览 PDF 尚未生成。', retryable: true }
  if (status === 404) return { code: 'NOT_FOUND', message: '找不到预览 PDF。', retryable: false }
  if (status === 416) {
    // 契约：不可满足的 Range 返回 416；前端已自动以整文件方式重取过一次仍失败才会到这里
    return {
      code: 'VIEWER_RANGE_NOT_SATISFIABLE',
      message: '按字节范围读取预览 PDF 失败（HTTP 416）。',
      retryable: true,
    }
  }
  if (status !== null && status >= 500) {
    return { code: 'INTERNAL_ERROR', message: `本地服务读取预览 PDF 出错（HTTP ${status}）。`, retryable: true }
  }
  if (status !== null) {
    return { code: 'INTERNAL_ERROR', message: `预览 PDF 请求失败（HTTP ${status}）。`, retryable: true }
  }
  if (name === 'InvalidPDFException' || name === 'FormatError') {
    return { code: 'PARSE_FAILED', message: '预览 PDF 文件损坏或格式无效。', retryable: false }
  }
  return { code: 'NETWORK_ERROR', message: '预览 PDF 加载失败。', retryable: true }
}

export function isRangeNotSatisfiable(e: unknown): boolean {
  return httpStatusOf(e) === 416
}
