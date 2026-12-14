import { perfEndAfterPaint } from '../lib/perf'
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type Ref } from 'react'
import type { ApiError, BBox } from '../api/types'
import type { AskAction, AskSelection } from '../qa/types'
import { isRangeNotSatisfiable, isRenderCancelled, pdfLoadError, PDFJS_IMPORT_ERROR } from './pdfErrors'
import { ErrorNotice } from '../components/ErrorNotice'
import { Icon } from '../components/Icon'
import { arrowTarget, useFocusTrap } from '../lib/focus'
import type { PDFDocumentProxy, RenderTask } from './pdfjs'
import { describeResourceFailures, pdfjsDocumentOptions, trackingBinaryDataFactory, type PdfjsResourceFailure } from './pdfjsOptions'
import { computeToolbarTop, extractPdfSelection, isPdfTextSelection, type ActiveSelection } from './selection'
import { SelectionToolbar } from './SelectionToolbar'
import { SelectionToolbarV2 } from '../deepread/SelectionToolbarV2'
import {
  clampScale,
  clampScrollTop,
  fitWidthScale,
  nextZoom,
  pageOffsets,
  readingPosition,
  resolveCurrentPage,
  scrollTopForPage,
  totalHeight,
  type JumpTargetState,
  type PageSize,
  type ReadingPosition,
  type ScrollState,
} from './pdfLayout'

/**
 * 交给父组件的阅读位置。following=false 表示正处在显式跳页中（平滑滚动未结束，或目标被滚动上限截断），
 * 此时父组件应以跳转目标为准；动画结束或用户自己滚动后恢复为 true，按阅读线跟随滚动。
 */
export interface ViewerReadingPosition extends ReadingPosition {
  following: boolean
}

export interface PdfViewerHandle {
  scrollToPage: (page: number, top?: number | null) => void
  /** F3 锚点联动：滚到目标页对应 block 的 bbox 并柔和闪烁 1.5 秒 */
  highlightBbox?: (page: number, bbox: BBox) => void
  clearHighlight?: () => void
}

interface BBoxHighlight {
  page: number
  bbox: BBox
  token: number
}

/** F3 锚点闪烁时长（ms），与规格 1.5 秒一致 */
export const BBOX_FLASH_MS = 1500

export interface OutlineItem {
  id: string
  title: string
  level: number
  page: number | null
}

type PdfjsModule = typeof import('./pdfjs')

async function resolveOutline(doc: PDFDocumentProxy): Promise<OutlineItem[]> {
  const raw = await doc.getOutline()
  if (!raw || raw.length === 0) return []
  const out: OutlineItem[] = []
  let n = 0
  const walk = async (items: typeof raw, level: number) => {
    for (const it of items) {
      let page: number | null = null
      try {
        const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest
        const ref = Array.isArray(dest) ? dest[0] : null
        if (ref && typeof ref === 'object') page = (await doc.getPageIndex(ref)) + 1
        else if (typeof ref === 'number') page = ref + 1
      } catch {
        page = null
      }
      out.push({ id: `pdf-outline-${n++}`, title: it.title, level, page })
      if (it.items?.length) await walk(it.items, level + 1)
    }
  }
  await walk(raw, 1)
  return out
}

function PdfPage({
  doc,
  lib,
  pageNumber,
  size,
  scale,
  top,
  render,
  highlight,
}: {
  doc: PDFDocumentProxy
  lib: PdfjsModule
  pageNumber: number
  size: PageSize
  scale: number
  top: number
  render: boolean
  highlight: BBoxHighlight | null
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const w = Math.floor(size.width * scale)
  const h = Math.floor(size.height * scale)

  useEffect(() => {
    if (!render) return
    let task: RenderTask | null = null
    let cancelled = false
    ;(async () => {
      try {
        const page = await doc.getPage(pageNumber)
        const canvas = canvasRef.current
        if (cancelled || !canvas) return
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        const viewport = page.getViewport({ scale: scale * dpr })
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        task = page.render({ canvas, viewport })
        await task.promise
        if (!cancelled) {
          setFailed(false)
          if (pageNumber === 1) perfEndAfterPaint('import-first-page')
        }
      } catch (e) {
        // 只忽略主动取消（缩放、卸载）；真实失败在页面上显示并可重试
        if (!cancelled && !isRenderCancelled(e)) setFailed(true)
      }
    })()
    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [doc, pageNumber, scale, render, attempt])

  // pdfjs 文本层：只由 pdfjs.TextLayer 渲染，绝不让 KaTeX 修改文本层，保证原生选中与复制不受影响
  useEffect(() => {
    if (!render || failed) return
    const container = textLayerRef.current
    if (!container || typeof lib.pdfjs.TextLayer !== 'function') return
    let cancelled = false
    let layer: { cancel: () => void; render: () => Promise<void> } | null = null
    ;(async () => {
      try {
        const page = await doc.getPage(pageNumber)
        if (cancelled || typeof page.getTextContent !== 'function') return
        const textContent = await page.getTextContent()
        if (cancelled) return
        container.replaceChildren()
        const textViewport = page.getViewport({ scale })
        layer = new lib.pdfjs.TextLayer({
          textContentSource: textContent,
          container,
          viewport: textViewport,
        })
        await layer.render()
      } catch {
        // 文本层取消或异常不影响画布渲染
      }
    })()
    return () => {
      cancelled = true
      layer?.cancel()
    }
  }, [doc, lib, pageNumber, scale, render, failed])

  const hl = highlight && highlight.page === pageNumber ? highlight : null

  return (
    <div
      className="absolute left-1/2 -translate-x-1/2 bg-white shadow-[0_0_0_1px_var(--xw-line)]"
      style={{ top, width: w, height: h }}
      data-page-number={pageNumber}
      data-render-failed={failed || undefined}
      aria-label={`第 ${pageNumber} 页`}
      role="img"
    >
      {render && <canvas ref={canvasRef} style={{ width: w, height: h, display: failed ? 'none' : 'block' }} />}
      {render && !failed && (
        <div
          ref={textLayerRef}
          className="textLayer"
          style={{ '--total-scale-factor': scale, '--scale-factor': scale } as CSSProperties}
          data-page-text-layer={pageNumber}
        />
      )}
      {hl && (
        <div
          key={hl.token}
          className="xw-bbox-highlight"
          data-testid="pdf-bbox-highlight"
          data-highlight-page={pageNumber}
          aria-hidden="true"
          style={{
            left: `${hl.bbox[0] * 100}%`,
            top: `${hl.bbox[1] * 100}%`,
            width: `${Math.max(0.5, (hl.bbox[2] - hl.bbox[0]) * 100)}%`,
            height: `${Math.max(0.5, (hl.bbox[3] - hl.bbox[1]) * 100)}%`,
          }}
        />
      )}
      {render && failed && (
        <div className="flex h-full flex-col items-center justify-center gap-2 bg-panel p-3 text-center" role="alert">
          <span className="text-error">第 {pageNumber} 页渲染失败</span>
          <button type="button" className="xw-btn" onClick={() => setAttempt((a) => a + 1)}>
            <Icon name="retry" size={16} /> 重试本页
          </button>
        </div>
      )}
    </div>
  )
}

export function PdfViewer({
  url,
  ref,
  onPageChange,
  onReadingPositionChange,
  onViewerNavigate,
  outlineFallback,
  onSelectionAction,
  hasActiveProfile = false,
  noProfileMessage,
  v02Actions = false,
  modelConfigured = true,
  onGuideToSettings,
}: {
  url: string
  ref?: Ref<PdfViewerHandle>
  onPageChange?: (page: number) => void
  /** 阅读位置变化（滚动、跳页、缩放、跳页动画结束）；用于右栏“当前位置”高亮 */
  onReadingPositionChange?: (pos: ViewerReadingPosition) => void
  /** 用户用原文自己的控件跳页（工具栏页码、翻页按钮、PDF 目录）；父组件据此放弃它发起的章节跳转锚点 */
  onViewerNavigate?: () => void
  /** PDF 自带目录为空时，目录抽屉改用解析出的章节 */
  outlineFallback?: OutlineItem[]
  /** F3 / v0.2 划词浮条动作回调；不传时不显示划词浮条 */
  onSelectionAction?: (action: AskAction, payload: AskSelection) => void
  hasActiveProfile?: boolean
  noProfileMessage?: string
  /** v0.2 M7 划词浮条（≥ 2 字符；解释/翻译/追问/结合我的方向） */
  v02Actions?: boolean
  /** 模型是否已配置（未配置时浮条仍显示，点击引导到设置） */
  modelConfigured?: boolean
  onGuideToSettings?: () => void
}) {
  const viewerBodyRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [lib, setLib] = useState<PdfjsModule | null>(null)
  const [libAttempt, setLibAttempt] = useState(0)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [sizes, setSizes] = useState<PageSize[]>([])
  const [error, setError] = useState<ApiError | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  /** CMap / 标准字体 / wasm 加载失败（页面仍可渲染，但相关文字或图片会缺失） */
  const [resourceFailures, setResourceFailures] = useState<PdfjsResourceFailure[]>([])
  const [scale, setScale] = useState(1)
  const [fitMode, setFitMode] = useState(true)
  const [containerW, setContainerW] = useState(0)
  const [viewport, setViewport] = useState({ top: 0, height: 800 })
  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [pdfOutline, setPdfOutline] = useState<OutlineItem[]>([])
  const [highlight, setHighlight] = useState<BBoxHighlight | null>(null)
  const highlightSeq = useRef(0)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [activeSelection, setActiveSelection] = useState<ActiveSelection | null>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  /** 用户通过 Escape / 点击外部 / 触发动作关闭浮条时记下选区 key，在选区真正变化前不再重新打开 */
  const dismissedSelectionKey = useRef<string | null>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const tocButtonRef = useRef<HTMLButtonElement>(null)
  useFocusTrap(drawerRef, drawerOpen)
  const pendingAnchor = useRef<{ page: number; frac: number } | null>(null)
  /** 显式跳页目标：页码状态以它为准，直到用户自己滚动 */
  const jumpTarget = useRef<JumpTargetState | null>(null)
  /** 文档就绪前收到的跳页请求，就绪后执行 */
  const pendingJump = useRef<{ page: number; top: number | null } | null>(null)
  const onPageChangeRef = useRef(onPageChange)
  const onReadingRef = useRef(onReadingPositionChange)
  const onNavigateRef = useRef(onViewerNavigate)
  useEffect(() => {
    onPageChangeRef.current = onPageChange
    onReadingRef.current = onReadingPositionChange
    onNavigateRef.current = onViewerNavigate
  })

  // 动态加载 pdfjs；失败后“重试”会递增 libAttempt 重新导入
  useEffect(() => {
    if (lib) return
    let alive = true
    import('./pdfjs').then(
      (m) => alive && setLib(m),
      () => alive && setError(PDFJS_IMPORT_ERROR),
    )
    return () => {
      alive = false
    }
  }, [lib, libAttempt])

  // 加载文档 + 各页尺寸；任何一步失败都进入错误态（不会停在“加载中”）
  useEffect(() => {
    if (!lib) return
    let alive = true
    const loading: { task: ReturnType<PdfjsModule['pdfjs']['getDocument']> | null } = { task: null }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError(null)
    setDoc(null)
    setSizes([])
    setPdfOutline([])
    setResourceFailures([])
    const BinaryDataFactory = trackingBinaryDataFactory((f) => {
      if (!alive) return
      setResourceFailures((prev) => (prev.some((p) => p.url === f.url) ? prev : [...prev, f]))
    })
    const load = async (disableRange: boolean): Promise<PDFDocumentProxy> => {
      const base = { url, ...pdfjsDocumentOptions(), useWorkerFetch: false, BinaryDataFactory }
      const t = lib.pdfjs.getDocument(disableRange ? { ...base, disableRange: true, disableStream: true } : base)
      loading.task = t
      return t.promise
    }
    ;(async () => {
      try {
        let d: PDFDocumentProxy
        try {
          d = await load(false)
        } catch (e) {
          // 契约：不可满足的 Range 返回 416；整文件重取一次
          if (!alive || !isRangeNotSatisfiable(e)) throw e
          void loading.task?.destroy()
          d = await load(true)
        }
        const s: PageSize[] = []
        for (let i = 1; i <= d.numPages; i++) {
          const p = await d.getPage(i)
          const v = p.getViewport({ scale: 1 })
          s.push({ width: v.width, height: v.height })
        }
        if (!alive) return
        setSizes(s)
        setDoc(d)
        resolveOutline(d).then(
          (o) => alive && setPdfOutline(o),
          () => {},
        )
      } catch (e) {
        if (alive) setError(pdfLoadError(e))
      }
    })()
    return () => {
      alive = false
      void loading.task?.destroy()
    }
  }, [lib, url, reloadKey])

  const retryLoad = () => {
    setError(null)
    if (!lib) setLibAttempt((a) => a + 1)
    else setReloadKey((k) => k + 1)
  }

  // 容器宽度
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const update = () => {
      setContainerW(el.clientWidth)
      setViewport({ top: el.scrollTop, height: el.clientHeight })
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [doc])

  // 适合宽度模式下随容器（含拖拽分栏）重算缩放
  const effectiveScale = fitMode && sizes.length && containerW ? fitWidthScale(containerW, sizes[0].width) : scale
  const offsets = useMemo(() => pageOffsets(sizes, effectiveScale), [sizes, effectiveScale])
  const height = useMemo(() => totalHeight(sizes, effectiveScale), [sizes, effectiveScale])

  const scrollState = (el: HTMLElement): ScrollState => ({
    scrollTop: el.scrollTop,
    viewportHeight: el.clientHeight,
    contentHeight: el.scrollHeight,
  })

  // 已通知过父组件的页码。副作用（通知父组件）不能放进 setState 的 updater：
  // updater 可能在 PdfViewer 渲染期间才执行，此时调父组件 setState 会触发 React 警告（联调 N1）。
  const publishedPage = useRef(1)
  const publishPage = useCallback((p: number) => {
    setPageInput(String(p))
    if (publishedPage.current === p) return
    publishedPage.current = p
    setCurrentPage(p)
    onPageChangeRef.current?.(p)
  }, [])

  // 阅读位置：只在变化时通知父组件（同样不放进 updater）
  const publishedReading = useRef('')
  const publishReading = useCallback(() => {
    const el = scrollRef.current
    if (!el || !offsets.length) return
    const pos = readingPosition(offsets, sizes, effectiveScale, scrollState(el))
    const jt = jumpTarget.current
    const following = !jt || (jt.arrived === true && !jt.clamped)
    const key = `${pos.page}:${pos.y.toFixed(4)}:${following}`
    if (key === publishedReading.current) return
    publishedReading.current = key
    onReadingRef.current?.({ ...pos, following })
  }, [offsets, sizes, effectiveScale])

  // 布局就绪或变化（缩放、分栏宽度）后报告一次阅读位置
  useEffect(() => {
    if (doc) publishReading()
  }, [doc, publishReading])

  const changeScale = (next: number, fit = false) => {
    const el = scrollRef.current
    if (el && offsets.length) {
      const p = resolveCurrentPage(offsets, scrollState(el), jumpTarget.current)
      const pageH = sizes[p - 1].height * effectiveScale
      pendingAnchor.current = { page: p, frac: Math.max(0, (el.scrollTop - offsets[p - 1]) / pageH) }
    }
    jumpTarget.current = null
    setFitMode(fit)
    setScale(clampScale(next))
  }

  // 缩放后保持阅读位置，并按新布局重算当前页
  useLayoutEffect(() => {
    const a = pendingAnchor.current
    const el = scrollRef.current
    if (!a || !el || !offsets.length) return
    pendingAnchor.current = null
    el.scrollTop = offsets[a.page - 1] + a.frac * sizes[a.page - 1].height * effectiveScale
    publishPage(resolveCurrentPage(offsets, scrollState(el), null))
    publishReading()
  }, [effectiveScale, offsets, sizes, publishPage, publishReading])

  /** 平滑滚动到达跳页目标（动画结束）：阅读位置恢复跟随滚动 */
  const markArrival = (el: HTMLElement) => {
    const jt = jumpTarget.current
    if (jt && !jt.arrived && Math.abs(el.scrollTop - jt.scrollTop) <= 1) jt.arrived = true
  }

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    setViewport({ top: el.scrollTop, height: el.clientHeight })
    markArrival(el)
    publishPage(resolveCurrentPage(offsets, scrollState(el), jumpTarget.current))
    publishReading()
  }

  // 用户自己滚动（滚轮、拖滚动条、触摸、键盘）时放弃显式跳页目标
  const releaseJumpTarget = () => {
    if (!jumpTarget.current) return
    jumpTarget.current = null
    publishReading()
  }

  const scrollToPage = useCallback(
    (page: number, top: number | null = null, forceInstant = false) => {
      const el = scrollRef.current
      if (!el || !offsets.length) {
        pendingJump.current = { page, top }
        return
      }
      const target = Math.min(Math.max(1, Math.round(page)), offsets.length)
      const st = scrollState(el)
      const desired = scrollTopForPage(offsets, sizes, effectiveScale, target, top)
      const dest = clampScrollTop(desired, st)
      const distance = Math.abs(dest - el.scrollTop)
      const useInstant = forceInstant || distance > Math.max(1, el.clientHeight * 0.85)
      jumpTarget.current = { page: target, scrollTop: dest, arrived: false, clamped: desired - dest > 1 }
      markArrival(el) // 已经在目标位置：scrollTo 不会触发 scroll 事件
      publishPage(target)
      publishReading()
      el.scrollTo({ top: dest, behavior: useInstant ? 'auto' : 'smooth' })
      if (useInstant) {
        setViewport({ top: dest, height: el.clientHeight })
      }
    },
    [offsets, sizes, effectiveScale, publishPage, publishReading],
  )

  // 文档就绪后执行待处理的跳页
  useEffect(() => {
    if (!doc || !offsets.length || !pendingJump.current) return
    const j = pendingJump.current
    pendingJump.current = null
    scrollToPage(j.page, j.top)
  }, [doc, offsets, scrollToPage])

  const clearHighlight = useCallback(() => {
    if (highlightTimer.current !== null) {
      clearTimeout(highlightTimer.current)
      highlightTimer.current = null
    }
    setHighlight(null)
  }, [])

  const highlightBbox = useCallback(
    (page: number, bbox: BBox) => {
      // 出处 bbox 跳转直接瞬时定位，保证目标 300ms 内可见并享有完整 1.5s 柔和闪烁
      scrollToPage(page, bbox[1], true)
      if (highlightTimer.current !== null) clearTimeout(highlightTimer.current)
      highlightSeq.current += 1
      setHighlight({ page, bbox, token: highlightSeq.current })
      highlightTimer.current = setTimeout(() => {
        highlightTimer.current = null
        setHighlight(null)
      }, BBOX_FLASH_MS)
    },
    [scrollToPage],
  )

  useEffect(() => () => {
    if (highlightTimer.current !== null) clearTimeout(highlightTimer.current)
  }, [])

  useImperativeHandle(ref, () => ({ scrollToPage, highlightBbox, clearHighlight }), [scrollToPage, highlightBbox, clearHighlight])

  const dismissSelection = useCallback(() => {
    const scrollerEl = scrollRef.current
    const bodyEl = viewerBodyRef.current
    if (scrollerEl && bodyEl) {
      const current = extractPdfSelection(scrollerEl, bodyEl)
      dismissedSelectionKey.current = current?.key ?? null
    }
    const selection = window.getSelection()
    if (scrollerEl && isPdfTextSelection(selection, scrollerEl)) selection?.removeAllRanges()
    setActiveSelection(null)
  }, [])

  const syncSelection = useCallback(() => {
    if (!onSelectionAction) return
    const scrollerEl = scrollRef.current
    const bodyEl = viewerBodyRef.current
    if (!scrollerEl || !bodyEl) return
    const next = extractPdfSelection(scrollerEl, bodyEl, v02Actions ? 2 : 1)
    if (!next) {
      dismissedSelectionKey.current = null
      setActiveSelection(null)
      return
    }
    if (dismissedSelectionKey.current === next.key) return
    dismissedSelectionKey.current = null
    setActiveSelection(next)
  }, [onSelectionAction, v02Actions])

  useEffect(() => {
    if (!onSelectionAction) return
    const onSelectionChange = () => {
      const scrollerEl = scrollRef.current
      const bodyEl = viewerBodyRef.current
      const current = scrollerEl && bodyEl ? extractPdfSelection(scrollerEl, bodyEl, v02Actions ? 2 : 1) : null
      if (!current) {
        dismissedSelectionKey.current = null
        setActiveSelection(null)
      } else if (dismissedSelectionKey.current && dismissedSelectionKey.current !== current.key) {
        dismissedSelectionKey.current = null
      }
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') dismissSelection()
    }
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      // 点击浮条内部按钮时不关闭，留给按钮的 onClick 处理
      if (toolbarRef.current?.contains(target)) return
      // 在 PDF 滚动区开始新点击/拖选：先收起旧浮条并清掉已关闭标记，新的 mouseup 会按新选区决定是否弹出
      if (scrollRef.current?.contains(target)) {
        dismissedSelectionKey.current = null
        setActiveSelection(null)
        return
      }
      // 点击右侧标签栏等外部区域：统一关闭浮条
      dismissSelection()
    }
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [onSelectionAction, dismissSelection, v02Actions])

  const hasActiveSelection = !!activeSelection
  useEffect(() => {
    if (!onSelectionAction || !hasActiveSelection) return
    const scrollerEl = scrollRef.current
    const bodyEl = viewerBodyRef.current
    if (!scrollerEl || !bodyEl) return
    const recompute = () => {
      const next = extractPdfSelection(scrollerEl, bodyEl, v02Actions ? 2 : 1)
      if (next && dismissedSelectionKey.current !== next.key) setActiveSelection(next)
    }
    window.addEventListener('resize', recompute)
    if (typeof ResizeObserver === 'undefined') return () => window.removeEventListener('resize', recompute)
    const ro = new ResizeObserver(recompute)
    ro.observe(bodyEl)
    ro.observe(scrollerEl)
    return () => {
      window.removeEventListener('resize', recompute)
      ro.disconnect()
    }
  }, [onSelectionAction, hasActiveSelection, v02Actions])

  /** 原文自身控件发起的跳页：先通知父组件，再跳 */
  const navigateFromViewer = (page: number) => {
    onNavigateRef.current?.()
    scrollToPage(page)
  }

  const numPages = sizes.length
  const outline = pdfOutline.length ? pdfOutline : (outlineFallback ?? [])

  // 目录抽屉：打开时焦点进入（第一个可跳转条目，没有则关闭按钮）；关闭时焦点回到“目录”按钮
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false)
    tocButtonRef.current?.focus()
  }, [])
  useEffect(() => {
    if (!drawerOpen) return
    const root = drawerRef.current
    const first = root?.querySelector<HTMLElement>('[data-toc-item]:not([disabled])') ?? root?.querySelector<HTMLElement>('button')
    first?.focus()
  }, [drawerOpen])
  const onDrawerKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeDrawer()
      return
    }
    const items = [...(drawerRef.current?.querySelectorAll<HTMLElement>('[data-toc-item]:not([disabled])') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLElement)
    const t = arrowTarget(e.key, i, items.length, 'vertical')
    if (t === null) return
    e.preventDefault()
    items[t]?.focus()
  }

  // 只渲染视口附近的页
  const renderFrom = viewport.top - viewport.height
  const renderTo = viewport.top + viewport.height * 2

  if (error) {
    return (
      <div className="p-pad" data-testid="pdf-error">
        <ErrorNotice
          error={error}
          actions={
            error.retryable ? (
              <button type="button" className="xw-btn" onClick={retryLoad}>
                <Icon name="retry" size={16} /> 重新加载
              </button>
            ) : undefined
          }
        />
      </div>
    )
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        className="flex h-11 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-chrome px-2"
        role="toolbar"
        aria-label="原文控制条"
      >
        <button
          ref={tocButtonRef}
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon"
          aria-label="目录"
          aria-expanded={drawerOpen}
          title="目录"
          onClick={() => setDrawerOpen((o) => !o)}
          disabled={!doc}
        >
          <Icon name="toc" />
        </button>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon"
          aria-label="上一页"
          onClick={() => navigateFromViewer(currentPage - 1)}
          disabled={!doc || currentPage <= 1}
        >
          <Icon name="chevron-left" />
        </button>
        <form
          className="flex items-center gap-1 xw-meta text-fg-muted"
          onSubmit={(e) => {
            e.preventDefault()
            const n = Number.parseInt(pageInput, 10)
            if (Number.isFinite(n)) navigateFromViewer(Math.min(Math.max(1, n), numPages))
          }}
        >
          <input
            className="xw-input w-12 text-center"
            style={{ height: 28, fontSize: 13 }}
            value={pageInput}
            onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
            aria-label="页码"
            inputMode="numeric"
            disabled={!doc}
          />
          <span>/ {numPages || '–'}</span>
        </form>
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon"
          aria-label="下一页"
          onClick={() => navigateFromViewer(currentPage + 1)}
          disabled={!doc || currentPage >= numPages}
        >
          <Icon name="chevron-right" />
        </button>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon"
          aria-label="缩小"
          onClick={() => changeScale(nextZoom(effectiveScale, -1))}
          disabled={!doc}
        >
          <Icon name="zoom-out" />
        </button>
        <span className="xw-meta w-12 text-center text-fg-muted" aria-live="polite">
          {Math.round(effectiveScale * 100)}%
        </span>
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon"
          aria-label="放大"
          onClick={() => changeScale(nextZoom(effectiveScale, 1))}
          disabled={!doc}
        >
          <Icon name="zoom-in" />
        </button>
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon"
          aria-label="适合宽度"
          aria-pressed={fitMode}
          title="适合宽度"
          onClick={() => changeScale(effectiveScale, true)}
          disabled={!doc}
        >
          <Icon name="fit-width" />
        </button>
      </div>

      {resourceFailures.length > 0 && (
        <div className="shrink-0 border-b border-line p-2" data-testid="pdf-resource-error">
          <ErrorNotice
            compact
            error={{ code: 'PDF_RESOURCE_FAILED', message: describeResourceFailures(resourceFailures), retryable: true }}
            actions={
              <button type="button" className="xw-btn" onClick={retryLoad}>
                <Icon name="retry" size={16} /> 重新加载原文
              </button>
            }
          />
        </div>
      )}

      <div ref={viewerBodyRef} className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          className="absolute inset-0 overflow-auto bg-page"
          onScroll={onScroll}
          onWheel={releaseJumpTarget}
          onPointerDown={releaseJumpTarget}
          onMouseUp={syncSelection}
          onKeyUp={(e) => {
            if (e.key === 'Escape') return
            syncSelection()
          }}
          onTouchStart={releaseJumpTarget}
          onKeyDown={releaseJumpTarget}
          tabIndex={0}
          aria-label="原文"
          data-testid="pdf-scroll"
        >
          {!doc ? (
            <div className="flex items-center gap-2 p-pad text-fg-muted" aria-busy="true">
              <Icon name="spinner" size={16} /> 正在加载原文…
            </div>
          ) : (
            <div className="relative" style={{ height, minWidth: Math.max(containerW - 18, Math.ceil(sizes[0].width * effectiveScale) + 16) }}>
              {sizes.map((s, i) => {
                const top = offsets[i]
                const bottom = top + s.height * effectiveScale
                return (
                  <PdfPage
                    key={i}
                    doc={doc}
                    lib={lib!}
                    pageNumber={i + 1}
                    size={s}
                    scale={effectiveScale}
                    top={top}
                    render={bottom >= renderFrom && top <= renderTo}
                    highlight={highlight}
                  />
                )
              })}
            </div>
          )}
        </div>

        {onSelectionAction && activeSelection && (
          v02Actions ? (
            <div ref={toolbarRef}>
              <SelectionToolbarV2
                selection={{
                  payload: activeSelection.payload,
                  anchor: {
                    top: activeSelection.anchor.top,
                    bottom: activeSelection.anchor.bottom,
                    centerX: 200,
                    right: 360,
                  },
                  key: activeSelection.key,
                }}
                hasActiveProfile={hasActiveProfile}
                noProfileMessage={noProfileMessage}
                modelConfigured={modelConfigured}
                positionMode="absolute"
                absoluteTop={computeToolbarTop(activeSelection.anchor, 44)}
                onGuideToSettings={() => {
                  dismissSelection()
                  onGuideToSettings?.()
                }}
                onAction={(action, payload) => {
                  dismissSelection()
                  onSelectionAction(action, { ...payload, source: 'pdf' })
                }}
              />
            </div>
          ) : (
            <SelectionToolbar
              ref={toolbarRef}
              selection={activeSelection}
              hasActiveProfile={hasActiveProfile}
              onAction={(action, payload) => {
                dismissSelection()
                onSelectionAction(action, payload)
              }}
            />
          )
        )}

        {drawerOpen && (
          <nav
            ref={drawerRef}
            aria-label="目录"
            className="absolute inset-y-0 left-0 z-10 flex w-[min(300px,85%)] flex-col border-r border-line bg-panel"
            onKeyDown={onDrawerKeyDown}
            tabIndex={-1}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-line px-3 py-2">
              <span className="font-semibold">{pdfOutline.length ? 'PDF 目录' : '章节目录'}</span>
              <button
                type="button"
                className="xw-btn xw-btn-ghost xw-btn-icon"
                aria-label="关闭目录"
                onClick={closeDrawer}
              >
                <Icon name="close" />
              </button>
            </div>
            {outline.length === 0 ? (
              <p className="p-3 xw-meta text-fg-muted">这份文档没有目录。</p>
            ) : (
              <ul className="overflow-y-auto py-1">
                {outline.map((o) => (
                  <li key={o.id}>
                    <button
                      type="button"
                      className="flex w-full items-baseline gap-2 py-1.5 pr-3 text-left hover:bg-page disabled:text-fg-muted"
                      style={{ paddingLeft: 12 + (o.level - 1) * 14 }}
                      disabled={o.page === null}
                      data-toc-item
                      onClick={() => {
                        if (o.page !== null) navigateFromViewer(o.page)
                        closeDrawer()
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{o.title}</span>
                      <span className="xw-meta text-fg-muted">{o.page ?? '无坐标'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </nav>
        )}
      </div>
    </div>
  )
}
