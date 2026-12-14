/**
 * docs/spec/api.md 的运行时形状校验：返回问题列表（空数组 = 符合契约）。
 * 契约规定“除标为可选的字段外，类型定义里的字段总是存在，可空字段用 null 表示”，因此必填字段 undefined 算违约；
 * 可选字段目前只有 PaperBlock.page_end。
 * HttpApiClient 在运行时用它校验每个成功响应（不符时抛 INVALID_RESPONSE）；测试里也用它发现 mock 与契约的偏离。
 */

export type Problems = string[]

const SOURCE = ['pdf', 'docx', 'arxiv']
const STATUS = ['queued', 'running', 'succeeded', 'failed']
export const KNOWN_TASK_PHASES = [
  'queued',
  'fetch_metadata',
  'download_pdf',
  'convert_preview',
  'publish_viewer',
  'parse',
  'formula_enrichment',
  'save',
]
const BLOCK = ['heading', 'paragraph', 'equation', 'table', 'figure', 'caption']
export const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
export const VERSIONED_ARXIV_ID = /^(\d{4}\.\d{4,5}|[a-z][a-z-]*(\.[A-Z]{2})?\/\d{7})v\d+$/

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function has(o: Record<string, unknown>, k: string, p: Problems, at: string): boolean {
  if (!(k in o) || o[k] === undefined) {
    p.push(`${at}.${k} 缺失`)
    return false
  }
  return true
}

export function str(o: Record<string, unknown>, k: string, p: Problems, at: string, nullable = false) {
  if (!has(o, k, p, at)) return
  const v = o[k]
  if (v === null && nullable) return
  if (typeof v !== 'string') p.push(`${at}.${k} 应为 string${nullable ? ' | null' : ''}`)
}

export function int(o: Record<string, unknown>, k: string, p: Problems, at: string, nullable = false, min = 0) {
  if (!has(o, k, p, at)) return
  const v = o[k]
  if (v === null && nullable) return
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) p.push(`${at}.${k} 应为 ≥${min} 的整数${nullable ? ' | null' : ''}`)
}

export function oneOf(o: Record<string, unknown>, k: string, values: string[], p: Problems, at: string) {
  if (!has(o, k, p, at)) return
  if (!values.includes(o[k] as string)) p.push(`${at}.${k}=${String(o[k])} 不在 ${values.join('|')}`)
}

export function time(o: Record<string, unknown>, k: string, p: Problems, at: string) {
  str(o, k, p, at)
  if (typeof o[k] === 'string' && !RFC3339.test(o[k] as string)) p.push(`${at}.${k} 不是 RFC 3339 时间`)
}

export function validateApiError(v: unknown, at = 'error'): Problems {
  const p: Problems = []
  if (!isObj(v)) return [`${at} 应为对象`]
  str(v, 'code', p, at)
  str(v, 'message', p, at)
  if (has(v, 'retryable', p, at) && typeof v.retryable !== 'boolean') p.push(`${at}.retryable 应为 boolean`)
  return p
}

/** 普通 API 错误包 {"error": ApiError} */
export function validateErrorEnvelope(v: unknown): Problems {
  if (!isObj(v)) return ['错误响应应为 {"error": ApiError} 对象']
  if (!('error' in v)) return ['错误响应缺少 error 字段']
  return validateApiError(v.error, 'error')
}

const EVENT_STATUS: Record<string, string[]> = { progress: ['queued', 'running'], done: ['succeeded'], error: ['failed'] }

/** SSE 事件数据（契约「任务与 SSE」表及 api-v02 §1.1 structure_updated）；taskId 给出时还要求 data.task_id 与之一致 */
export function validateTaskEvent(type: string, data: unknown, taskId?: string): Problems {
  const at = `SSE ${type}`
  if (type === 'structure_updated') {
    if (!isObj(data)) return [`${at} 的 data 应为对象`]
    const p: Problems = []
    str(data, 'task_id', p, at)
    str(data, 'paper_id', p, at)
    str(data, 'doc_version', p, at)
    int(data, 'structure_version', p, at, false, 1)
    if (taskId !== undefined && typeof data.task_id === 'string' && data.task_id !== taskId) {
      p.push(`${at}.task_id 与订阅的任务不一致`)
    }
    return p
  }
  if (!(type in EVENT_STATUS)) return [`${at} 不是已知事件`]
  if (!isObj(data)) return [`${at} 的 data 应为对象`]
  const p: Problems = []
  str(data, 'task_id', p, at)
  str(data, 'paper_id', p, at)
  oneOf(data, 'status', EVENT_STATUS[type], p, at)
  if (taskId !== undefined && typeof data.task_id === 'string' && data.task_id !== taskId) p.push(`${at}.task_id 与订阅的任务不一致`)
  if (type === 'progress' && has(data, 'progress', p, at)) {
    if (!isObj(data.progress)) p.push(`${at}.progress 应为对象`)
    else {
      str(data.progress, 'phase', p, `${at}.progress`)
      str(data.progress, 'message', p, `${at}.progress`)
    }
  }
  if (type === 'error' && has(data, 'error', p, at)) p.push(...validateApiError(data.error, `${at}.error`))
  return p
}

export function validateImportAccepted(v: unknown): Problems {
  const p: Problems = []
  if (!isObj(v)) return ['ImportAccepted 应为对象']
  str(v, 'paper_id', p, 'ImportAccepted')
  str(v, 'task_id', p, 'ImportAccepted')
  return p
}

export function validatePaperMetadata(v: unknown, at = 'metadata'): Problems {
  const p: Problems = []
  if (!isObj(v)) return [`${at} 应为对象`]
  str(v, 'title', p, at)
  if (has(v, 'authors', p, at) && (!Array.isArray(v.authors) || v.authors.some((a) => typeof a !== 'string'))) {
    p.push(`${at}.authors 应为 string[]`)
  }
  int(v, 'year', p, at, true)
  str(v, 'abstract', p, at, true)
  str(v, 'original_filename', p, at, true)
  str(v, 'source_url', p, at, true)
  str(v, 'arxiv_id', p, at, true)
  int(v, 'page_count', p, at, true, 1)
  return p
}

export function validatePaper(v: unknown): Problems {
  const at = 'Paper'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'id', p, at)
  oneOf(v, 'source_type', SOURCE, p, at)
  oneOf(v, 'status', STATUS, p, at)
  str(v, 'task_id', p, at)
  time(v, 'created_at', p, at)
  time(v, 'updated_at', p, at)
  if (has(v, 'metadata', p, at)) p.push(...validatePaperMetadata(v.metadata, `${at}.metadata`))
  const m = isObj(v.metadata) ? v.metadata : {}
  // 语义：arXiv 收到元数据（成功即已收到）后 arxiv_id 为版本化 ID，source_url 为官方 abs URL
  if (v.source_type === 'arxiv' && v.status === 'succeeded') {
    if (typeof m.arxiv_id !== 'string' || !VERSIONED_ARXIV_ID.test(m.arxiv_id)) {
      p.push(`${at}.metadata.arxiv_id 成功后应为版本化 ID（实际 ${String(m.arxiv_id)}）`)
    } else if (m.source_url !== `https://arxiv.org/abs/${m.arxiv_id}`) {
      p.push(`${at}.metadata.source_url 应为 https://arxiv.org/abs/${m.arxiv_id}`)
    }
  }
  if (v.source_type !== 'arxiv' && m.arxiv_id !== null && m.arxiv_id !== undefined) {
    p.push(`${at}.metadata.arxiv_id 非 arXiv 来源应为 null`)
  }
  return p
}

export function validateTask(v: unknown): Problems {
  const at = 'Task'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'id', p, at)
  str(v, 'paper_id', p, at)
  oneOf(v, 'status', STATUS, p, at)
  if (has(v, 'progress', p, at)) {
    if (!isObj(v.progress)) p.push(`${at}.progress 应为对象`)
    else {
      str(v.progress, 'phase', p, `${at}.progress`)
      str(v.progress, 'message', p, `${at}.progress`)
    }
  }
  if (has(v, 'error', p, at)) {
    if (v.error !== null) p.push(...validateApiError(v.error, `${at}.error`))
    if (v.status === 'failed' && v.error === null) p.push(`${at}.error 失败任务应有错误`)
    if (v.status !== 'failed' && v.error !== null) p.push(`${at}.error 非失败任务应为 null`)
  }
  int(v, 'last_event_id', p, at)
  time(v, 'created_at', p, at)
  time(v, 'updated_at', p, at)
  return p
}

export function validateDoc(v: unknown): Problems {
  const at = 'NormalizedPaperDoc'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  if (v.schema_version !== 1 && v.schema_version !== 2) p.push(`${at}.schema_version 应为 1 或 2`)
  str(v, 'paper_id', p, at)
  oneOf(v, 'source_type', SOURCE, p, at)
  if (has(v, 'metadata', p, at)) p.push(...validatePaperMetadata(v.metadata, `${at}.metadata`))
  if (has(v, 'viewer_asset', p, at)) {
    const va = v.viewer_asset
    if (!isObj(va)) p.push(`${at}.viewer_asset 应为对象`)
    else {
      if (va.url !== `/api/papers/${String(v.paper_id)}/viewer.pdf`) p.push(`${at}.viewer_asset.url 应为 /api/papers/{id}/viewer.pdf`)
      if (va.media_type !== 'application/pdf') p.push(`${at}.viewer_asset.media_type 应为 application/pdf`)
    }
  }
  if (!Array.isArray(v.blocks)) return [...p, `${at}.blocks 应为数组`]
  const ids = new Set<string>()
  v.blocks.forEach((b: unknown, i: number) => {
    const bat = `${at}.blocks[${i}]`
    if (!isObj(b)) return p.push(`${bat} 应为对象`)
    str(b, 'block_id', p, bat)
    if (typeof b.block_id === 'string') {
      if (ids.has(b.block_id)) p.push(`${bat}.block_id 重复`)
      ids.add(b.block_id)
    }
    oneOf(b, 'type', BLOCK, p, bat)
    if (has(b, 'section_path', p, bat) && (!Array.isArray(b.section_path) || b.section_path.some((s) => typeof s !== 'string'))) {
      p.push(`${bat}.section_path 应为 string[]`)
    }
    str(b, 'markdown_latex', p, bat)
    int(b, 'page', p, bat, true, 1)
    if (b.type === 'heading') {
      int(b, 'heading_level', p, bat, false, 1)
      const sp = b.section_path as string[]
      if (Array.isArray(sp) && sp[sp.length - 1] !== b.block_id) p.push(`${bat}.section_path 末项应为标题自身 ID`)
    } else if (has(b, 'heading_level', p, bat) && b.heading_level !== null) {
      p.push(`${bat}.heading_level 非标题应为 null`)
    }
    // 可选 page_end：跨页块的最晚来源页（> page，≤ 预览页数，bbox 必须为 null）
    if ('page_end' in b && b.page_end !== undefined) {
      const pe = b.page_end
      if (typeof pe !== 'number' || !Number.isInteger(pe) || pe < 1) p.push(`${bat}.page_end 应为 ≥1 的整数（可省略）`)
      else {
        if (typeof b.page !== 'number') p.push(`${bat}.page_end 存在时 page 必须存在`)
        else if (pe <= b.page) p.push(`${bat}.page_end 应大于 page`)
        const pc = isObj(v.metadata) ? v.metadata.page_count : null
        if (typeof pc === 'number' && pe > pc) p.push(`${bat}.page_end 不应超过预览页数 ${pc}`)
        if (b.bbox !== null && b.bbox !== undefined) p.push(`${bat}.bbox 跨页块应为 null`)
      }
    }
    if (has(b, 'bbox', p, bat) && b.bbox !== null) {
      const bb = b.bbox
      if (!Array.isArray(bb) || bb.length !== 4 || bb.some((x) => typeof x !== 'number' || x < 0 || x > 1)) {
        p.push(`${bat}.bbox 应为 [0,1] 内的 4 个数`)
      } else if (!(bb[0] < bb[2] && bb[1] < bb[3])) p.push(`${bat}.bbox 应满足 x0<x1、y0<y1`)
      if (b.page === null) p.push(`${bat}.bbox 存在时 page 必须存在`)
    }
  })
  return p
}
