/**
 * 传给 pdfjs getDocument 的本地数据地址（文件由 vite.config.ts 的 pdfjsAssets 插件提供）：
 *  - cMapUrl：预置 Adobe CMap，中文/日文/韩文 PDF 使用非嵌入 CID 字体时必需，缺了会显示成空白或乱码；
 *  - standardFontDataUrl：未嵌入的标准 14 字体；
 *  - wasmUrl / iccUrl：JPX、JBIG2 图像解码与 ICC 颜色。
 * 用同源绝对 URL：worker 内 fetch 时相对路径会按 worker 脚本地址解析。不使用 CDN。
 */
export const PDFJS_DATA_PREFIX = 'assets/pdfjs/'

export function pdfjsDataUrl(dir: 'cmaps' | 'standard_fonts' | 'wasm' | 'iccs', base = import.meta.env.BASE_URL, origin = globalThis.location?.href): string {
  const path = `${base.endsWith('/') ? base : `${base}/`}${PDFJS_DATA_PREFIX}${dir}/`
  return origin ? new URL(path, origin).href : path
}

export function pdfjsDocumentOptions() {
  return {
    cMapUrl: pdfjsDataUrl('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: pdfjsDataUrl('standard_fonts'),
    wasmUrl: pdfjsDataUrl('wasm'),
    iccUrl: pdfjsDataUrl('iccs'),
  } as const
}

export type PdfjsResourceKind = 'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl'

export interface PdfjsResourceFailure {
  kind: PdfjsResourceKind
  filename: string
  url: string
  /** HTTP 状态；网络错误为 null */
  status: number | null
}

/**
 * 可观测的 BinaryDataFactory（复核必须改 9）：pdfjs 在 worker 里取 CMap/字体失败时只打一条 worker 警告，
 * 中文区域直接空白、页面没有任何提示。改为在主线程取（getDocument 传 useWorkerFetch:false + 本工厂），
 * 失败时回调 onFailure，由界面显示可读错误与重试。代价：useWorkerFetch:false 时 pdfjs 不启用 qcms wasm
 * 做 ICC 颜色管理（回退到 JS 颜色转换），对论文 PDF 影响很小。
 */
export function trackingBinaryDataFactory(onFailure: (f: PdfjsResourceFailure) => void) {
  return class TrackingBinaryDataFactory {
    private readonly urls: Record<PdfjsResourceKind, string | null>

    constructor({
      cMapUrl = null,
      standardFontDataUrl = null,
      wasmUrl = null,
    }: {
      cMapUrl?: string | null
      standardFontDataUrl?: string | null
      wasmUrl?: string | null
    }) {
      this.urls = { cMapUrl, standardFontDataUrl, wasmUrl }
    }

    async fetch({ kind, filename }: { kind: PdfjsResourceKind; filename: string }): Promise<Uint8Array> {
      const base = this.urls[kind]
      if (!base) throw new Error(`缺少 pdfjs 参数 ${kind}`)
      const url = `${base}${filename}`
      let status: number | null = null
      try {
        const res = await globalThis.fetch(url)
        status = res.status
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return new Uint8Array(await res.arrayBuffer())
      } catch (e) {
        onFailure({ kind, filename, url, status })
        throw new Error(`Unable to load ${kind} data at: ${url} (${e instanceof Error ? e.message : String(e)})`, { cause: e })
      }
    }
  }
}

const KIND_LABEL: Record<PdfjsResourceKind, string> = {
  cMapUrl: '中文等文字所需的字符映射（CMap）',
  standardFontDataUrl: '标准字体',
  wasmUrl: '图像解码组件',
}

/** 资源失败 → 给用户看的说明（按类型合并，列出文件与状态） */
export function describeResourceFailures(failures: PdfjsResourceFailure[]): string {
  const byKind = new Map<PdfjsResourceKind, PdfjsResourceFailure[]>()
  for (const f of failures) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f])
  const parts = [...byKind].map(([kind, fs]) => {
    const files = fs
      .slice(0, 3)
      .map((f) => `${f.filename}（${f.status === null ? '网络错误' : `HTTP ${f.status}`}）`)
      .join('、')
    const more = fs.length > 3 ? ` 等 ${fs.length} 个文件` : ''
    const effect = kind === 'wasmUrl' ? '部分图片可能无法显示' : '相关文字可能显示为空白'
    return `${KIND_LABEL[kind]}加载失败：${files}${more}，${effect}。`
  })
  return parts.join('')
}
