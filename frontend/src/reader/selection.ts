import type { BBox } from '../api/types'
import type { AskSelection } from '../qa/types'

export interface SelectionAnchor {
  /** 选区顶边相对 PdfViewer 内容区顶部的距离（px） */
  top: number
  /** 选区底边相对 PdfViewer 内容区顶部的距离（px） */
  bottom: number
  /** PdfViewer 内容区可视高度（px） */
  containerHeight: number
}

export interface ActiveSelection {
  payload: AskSelection
  anchor: SelectionAnchor
  /** 用于去重与识别“同一次选区已通过 Escape/点击外部关闭” */
  key: string
}

const MAX_RECTS = 64
const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
const round4 = (v: number) => Math.round(v * 10000) / 10000

export function selectionKey(payload: AskSelection): string {
  return `${payload.page}|${payload.text}|${JSON.stringify(payload.rects)}`
}

/**
 * 按浮条实测高度计算浮条 top（px），保证尽量不遮住选区且不越出容器上下边界：
 * 1. 优先放在选区上方（anchor.top - toolbarHeight - gap），若 >= margin 则采用；
 * 2. 上方空间不足时翻转到选区下方（anchor.bottom + gap），若不超出底边（containerHeight - margin）则采用；
 * 3. 若上下两侧都放不下，取空间更大的一侧并钳位到 [margin, containerHeight - margin - toolbarHeight]。
 */
export function computeToolbarTop(
  anchor: SelectionAnchor,
  toolbarHeight: number,
  gap = 8,
  margin = 8,
): number {
  const h = Math.max(0, toolbarHeight)
  const containerH = anchor.containerHeight
  if (containerH <= 0) return margin

  const maxTop = Math.max(margin, containerH - margin - h)
  const aboveTop = anchor.top - h - gap
  if (aboveTop >= margin) {
    return Math.min(aboveTop, maxTop)
  }

  const belowTop = anchor.bottom + gap
  if (belowTop + h <= containerH - margin) {
    return Math.max(margin, belowTop)
  }

  const spaceAbove = anchor.top - margin
  const spaceBelow = containerH - margin - anchor.bottom
  const preferred = spaceAbove >= spaceBelow ? aboveTop : belowTop
  return Math.min(maxTop, Math.max(margin, preferred))
}

function closestTextLayer(node: Node | null): HTMLElement | null {
  if (!node) return null
  const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element | null)
  return el?.closest<HTMLElement>('[data-page-text-layer]') ?? null
}

export function isPdfTextSelection(selection: Selection | null, scrollContainer: HTMLElement): boolean {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
  const anchor = closestTextLayer(selection.anchorNode)
  const focus = closestTextLayer(selection.focusNode)
  return !!anchor && !!focus && scrollContainer.contains(anchor) && scrollContainer.contains(focus)
}

function normalizeRect(r: DOMRect, pageRect: DOMRect): BBox | null {
  if (pageRect.width <= 0 || pageRect.height <= 0) return null
  if (r.width <= 0 || r.height <= 0) return null
  const x0 = round4(clamp01((r.left - pageRect.left) / pageRect.width))
  const y0 = round4(clamp01((r.top - pageRect.top) / pageRect.height))
  const x1 = round4(clamp01((r.right - pageRect.left) / pageRect.width))
  const y1 = round4(clamp01((r.bottom - pageRect.top) / pageRect.height))
  // 契约 api-f3.md：0 <= x0 < x1 <= 1、0 <= y0 < y1 <= 1
  if (x0 >= x1 || y0 >= y1) return null
  return [x0, y0, x1, y1]
}

/**
 * 从浏览器的 window.getSelection() 提取 PDF 文本层内的选区（对齐 api-f3.md AskSelection）。
 * 只读取选区，不修改 DOM 或拦截复制事件；选区不在 pdfjs 文本层内时返回 null。
 */
export function extractPdfSelection(
  scrollContainer: HTMLElement,
  viewerRoot: HTMLElement,
  minLength = 1,
): ActiveSelection | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const text = sel.toString().trim()
  if (text.length < minLength) return null

  const anchorLayer = closestTextLayer(sel.anchorNode)
  const focusLayer = closestTextLayer(sel.focusNode)
  const layer = anchorLayer ?? focusLayer
  if (!layer || !scrollContainer.contains(layer)) return null

  const page = Number.parseInt(layer.dataset.pageTextLayer ?? '', 10)
  if (!Number.isInteger(page) || page < 1) return null

  const range = sel.getRangeAt(0)
  const pageRect = layer.getBoundingClientRect()
  const rootRect = viewerRoot.getBoundingClientRect()

  const rects: BBox[] = []
  const rawRects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
  for (const r of rawRects) {
    if (rects.length >= MAX_RECTS) break
    const norm = normalizeRect(r, pageRect)
    if (norm) rects.push(norm)
  }
  const bounding = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null
  if (rects.length === 0 && bounding) {
    const norm = normalizeRect(bounding, pageRect)
    if (norm) rects.push(norm)
  }

  const containerHeight = rootRect.height > 0 ? rootRect.height : viewerRoot.clientHeight
  const hasBox = !!bounding && (bounding.width > 0 || bounding.height > 0)
  const anchor: SelectionAnchor = hasBox
    ? {
        top: bounding.top - rootRect.top,
        bottom: bounding.bottom - rootRect.top,
        containerHeight,
      }
    : {
        top: 16,
        bottom: 36,
        containerHeight,
      }

  const payload: AskSelection = { source: 'pdf', page, text: text.slice(0, 4000), rects }
  return { payload, anchor, key: selectionKey(payload) }
}
