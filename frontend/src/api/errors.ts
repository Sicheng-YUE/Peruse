import type { ApiError } from './types'

/** 客户端抛出的统一错误：既有 HTTP 状态，也带契约里的 ApiError。 */
export class ApiRequestError extends Error {
  readonly status: number
  readonly apiError: ApiError

  constructor(status: number, apiError: ApiError) {
    super(apiError.message)
    this.name = 'ApiRequestError'
    this.status = status
    this.apiError = apiError
  }

  get code(): string {
    return this.apiError.code
  }
}

export function isApiRequestError(e: unknown): e is ApiRequestError {
  return e instanceof ApiRequestError
}

/** 请求被 AbortSignal 取消（组件卸载、切换论文、被更新的同类请求取代）；调用方应忽略，不当作错误展示 */
export function isAbortError(e: unknown): boolean {
  return (e as { name?: unknown })?.name === 'AbortError'
}

export function abortError(signal?: AbortSignal): unknown {
  const r = signal?.reason
  if (isAbortError(r)) return r
  return new DOMException('请求已取消。', 'AbortError')
}

/** 把任意异常折算成 ApiError，供 UI 统一展示。 */
export function toApiError(e: unknown): ApiError {
  if (isApiRequestError(e)) return e.apiError
  if (e instanceof Error) return { code: 'INTERNAL_ERROR', message: e.message || '未知错误', retryable: true }
  return { code: 'INTERNAL_ERROR', message: '未知错误', retryable: true }
}

export interface ErrorPresentation {
  title: string
  /** 给用户的下一步建议；为空时只显示后端 message */
  hint: string | null
}

/**
 * 错误码 → 界面标题与建议（调研报告 5.2.3 错误与降级态）。
 * 后端 message 已可直接给用户看，这里只补标题和可操作的建议。
 */
export function presentError(err: ApiError): ErrorPresentation {
  switch (err.code) {
    case 'UNSUPPORTED_FORMAT':
      return { title: '不支持的格式', hint: '只支持 .pdf 与 .docx 文件，或粘贴 arXiv 链接/ID。' }
    case 'FILE_TOO_LARGE':
      return { title: '文件过大', hint: '单个文件上限 100 MiB。' }
    case 'INVALID_ARXIV_ID':
      return { title: 'arXiv 标识无效', hint: '支持 2401.01234、hep-th/9901001 这类 ID，或 arxiv.org/abs/… 与 /pdf/… 链接。' }
    case 'INVALID_REQUEST':
      return { title: '请求无效', hint: null }
    case 'ARXIV_RATE_LIMITED':
      return { title: 'arXiv 访问受限', hint: '请稍候重试，或直接拖入已下载的 PDF。' }
    case 'ARXIV_NOT_FOUND':
      return { title: 'arXiv 上找不到这篇论文', hint: '请核对 ID 或链接。' }
    case 'ARXIV_FETCH_FAILED':
      return { title: 'arXiv 抓取失败', hint: '可能是网络问题，可重试，或直接拖入已下载的 PDF。' }
    case 'PDF_ENCRYPTED':
      return { title: '这是加密的 PDF', hint: '请先解密（去掉打开密码）后重新导入。' }
    case 'WORD_CONVERSION_FAILED':
      return { title: 'Word 转换预览失败', hint: '可另存为 PDF 后导入。' }
    case 'PARSE_FAILED':
      return { title: '解析失败', hint: null }
    case 'NETWORK_ERROR':
      return { title: '连不上本地服务', hint: '请确认后端已启动（bash backend/start.sh）。' }
    case 'VIEWER_RANGE_NOT_SATISFIABLE':
      return { title: '预览 PDF 读取失败', hint: '服务端无法满足按字节范围的读取，已尝试整文件读取。可重新加载；若仍失败，请检查本地服务日志。' }
    case 'VIEWER_NOT_READY':
      return { title: '预览尚未生成', hint: '解析完成后再试。' }
    case 'INTERNAL_ERROR':
      return { title: '本地服务出错', hint: null }
    case 'NOT_FOUND':
      return { title: '找不到这篇论文', hint: '它可能已被删除。' }
    case 'FORBIDDEN_ORIGIN':
      return { title: '请求被本地服务拒绝', hint: '开发端口变更后需同步设置后端 PERUSE_DEV_ORIGIN。' }
    case 'PDF_RESOURCE_FAILED':
      return { title: '原文显示所需的资源加载失败', hint: '请确认本地服务能访问 /assets/pdfjs/（必要时重新构建前端并重启服务），然后重新加载原文。' }
    case 'INVALID_RESPONSE':
      return {
        title: '本地服务返回的数据格式不对',
        hint: '前端与后端版本可能不一致。请把两者更新到同一版本后重启服务（bash backend/start.sh）再试。',
      }
    case 'TASK_NOT_RETRYABLE':
      return { title: '当前不能重试', hint: null }
    // ---------- F2（docs/spec/api-f2.md「错误」） ----------
    case 'PROVIDER_NOT_CONFIGURED':
      return { title: '还没有配置这个模型', hint: '在设置里为它填写密钥并测通；左栏原文照常可读。' }
    case 'PROVIDER_AUTH':
      return { title: '模型密钥被拒绝（401）', hint: '在设置里重新填写密钥，或换一个模型重试。已有内容不受影响。' }
    case 'PROVIDER_QUOTA':
      return { title: '模型余额或配额不足（402）', hint: '充值后重试，或换一个模型。' }
    case 'PROVIDER_PARAMETERS':
      return { title: '模型拒绝了请求参数（400）', hint: '换一个模型重试；推理模型可试着关闭思考模式。' }
    case 'PROVIDER_REGION_MISMATCH':
      return { title: '密钥与区域端点不匹配', hint: '核对区域（例如 Kimi 的 moonshot.cn 与 moonshot.ai 密钥不通用）后重新填写或切换区域。' }
    case 'PROVIDER_RATE_LIMITED':
      return { title: '模型暂时限流', hint: '稍候重试。' }
    case 'PROVIDER_UNAVAILABLE':
      return { title: '模型服务暂时不可用', hint: '稍候重试，或换一个模型。' }
    case 'PROVIDER_TIMEOUT':
      return { title: '模型请求超时', hint: '调用已中断，不会自动重放（计费状态不明）。需要时手动重试或换模型。' }
    case 'GUIDE_INVALID_OUTPUT':
      return { title: '模型输出不符合导览结构', hint: '已自动补发两次仍未通过校验。可重试或换一个模型。' }
    case 'GUIDE_INTERRUPTED':
      return { title: '生成被中断', hint: '本地任务进程中断，调用不会自动重放。需要时手动重试。' }
    case 'GUIDE_CANCELLED':
      return { title: '已中断生成', hint: '已发布的 Pass 保留；需要时可重新生成。' }
    case 'GUIDE_CONTEXT_LIMIT':
      return { title: '论文超出模型上下文', hint: '换一个上下文更大的模型。' }
    case 'GUIDE_NOT_READY':
      return { title: '还没有可局部重生成的结果', hint: '先生成整个 Pass。' }
    case 'SECRET_WRITE_DISABLED':
      return { title: '当前部署不允许在界面写入密钥', hint: '请在 ~/.config/peruse/secrets.env 中配置。' }
    case 'TASK_NOT_CANCELLABLE':
      return { title: '任务已结束，无法中断', hint: null }
    default:
      return { title: '出错了', hint: null }
  }
}
