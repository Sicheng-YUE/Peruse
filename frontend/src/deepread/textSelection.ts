import type { PaperBlock } from '../api/types'
import type { AskSelection } from '../qa/types'

export interface FloatingSelectionAnchor {
  /** 选区相对视口顶部的距离（px） */
  top: number
  /** 选区底边相对视口顶部的距离（px） */
  bottom: number
  /** 选区水平中心相对视口左侧的距离（px） */
  centerX: number
  /** 选区右边相对视口左侧的距离（px） */
  right: number
}

export interface TextModeSelection {
  payload: AskSelection
  anchor: FloatingSelectionAnchor
  key: string
  /** 选区跨越的 body 块超过上限，只提交了前 MAX_BLOCK_IDS 个；后端会退为无出处的回答（M7 复审 S-4） */
  overflow?: boolean
}

export const MAX_BLOCK_IDS = 8
const MAX_SELECTION_CHARS = 4000

function closestBlockElement(node: Node | null, container: HTMLElement): HTMLElement | null {
  let cur: Node | null = node
  while (cur && cur !== container) {
    if (cur instanceof HTMLElement && cur.dataset.blockId) {
      return cur
    }
    cur = cur.parentNode
  }
  return null
}

/**
 * 给定起止块 ID，在 role=body 的可读块数组中按阅读顺序截取起止之间（含两端）的块 ID，最多 8 个。
 * 跨块、跨公式选区直接返回块序列，不做几何映射（api-v02 §8.2）。
 */
export function resolveBlockRange(
  startBlockId: string | null,
  endBlockId: string | null,
  bodyBlocks: PaperBlock[],
): string[] {
  return resolveBlockSpan(startBlockId, endBlockId, bodyBlocks).ids
}

/** 同 resolveBlockRange，另外报告选区是否超过块数上限（此时 ids 只含前 MAX_BLOCK_IDS 个） */
export function resolveBlockSpan(
  startBlockId: string | null,
  endBlockId: string | null,
  bodyBlocks: PaperBlock[],
): { ids: string[]; overflow: boolean } {
  if (!startBlockId && !endBlockId) return { ids: [], overflow: false }
  const aId = startBlockId ?? endBlockId!
  const bId = endBlockId ?? startBlockId!
  const idxA = bodyBlocks.findIndex((b) => b.block_id === aId)
  const idxB = bodyBlocks.findIndex((b) => b.block_id === bId)
  if (idxA < 0 && idxB < 0) return { ids: [], overflow: false }
  if (idxA < 0) return { ids: [bId], overflow: false }
  if (idxB < 0) return { ids: [aId], overflow: false }
  const lo = Math.min(idxA, idxB)
  const hi = Math.max(idxA, idxB)
  return {
    ids: bodyBlocks.slice(lo, Math.min(hi + 1, lo + MAX_BLOCK_IDS)).map((b) => b.block_id),
    overflow: hi - lo + 1 > MAX_BLOCK_IDS,
  }
}

/**
 * 从排版原文（TextModeView）容器内提取 DOM 选区：
 * - 至少选中 minLength（默认 2）个非空字符才触发
 * - 直接提交 source="text"、rects=[]、block_ids（起止块之间的 role=body 块），不做几何映射
 * - 只读 window.getSelection()，不修改 DOM 或影响阅读位置
 */
export function extractTextModeSelection(
  container: HTMLElement,
  bodyBlocks: PaperBlock[],
  minLength = 2,
): TextModeSelection | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null

  const text = sel.toString().trim()
  if (text.length < minLength) return null

  const range = sel.getRangeAt(0)
  const startEl = closestBlockElement(range.startContainer, container)
  const endEl = closestBlockElement(range.endContainer, container)
  if (!startEl && !endEl) return null

  const { ids: blockIds, overflow } = resolveBlockSpan(
    startEl?.dataset.blockId ?? null,
    endEl?.dataset.blockId ?? null,
    bodyBlocks,
  )
  if (blockIds.length === 0) return null

  const firstBlock = bodyBlocks.find((b) => b.block_id === blockIds[0])
  const pageFromDom = startEl?.dataset.page ? Number.parseInt(startEl.dataset.page, 10) : NaN
  const page = firstBlock?.page ?? (Number.isInteger(pageFromDom) && pageFromDom >= 1 ? pageFromDom : null)

  const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null
  const fallbackRect = (startEl ?? endEl)?.getBoundingClientRect()
  const box = rect && (rect.width > 0 || rect.height > 0) ? rect : fallbackRect
  const anchor: FloatingSelectionAnchor = box
    ? {
        top: box.top,
        bottom: box.bottom,
        centerX: box.left + box.width / 2,
        right: box.right,
      }
    : {
        top: 120,
        bottom: 144,
        centerX: 320,
        right: 480,
      }

  const trimmed = text.slice(0, MAX_SELECTION_CHARS)
  const payload: AskSelection = {
    source: 'text',
    page,
    text: trimmed,
    rects: [],
    block_ids: blockIds,
  }
  const key = `text|${blockIds.join(',')}|${trimmed}`
  return { payload, anchor, key, ...(overflow ? { overflow: true } : {}) }
}

/**
 * 计算视口定位（position: fixed）划词浮条的 top/left：
 * - 优先放在选区上方（anchor.top - height - gap）；空间不够（< topBound）时翻转到选区下方（anchor.bottom + gap）
 * - 水平居中于选区并钳位在 [margin, viewportWidth - margin - width] 内
 */
export function computeFloatingToolbarPosition(
  anchor: FloatingSelectionAnchor,
  toolbarWidth: number,
  toolbarHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  topBound = 60,
  gap = 8,
  margin = 8,
): { top: number; left: number; placement: 'above' | 'below' } {
  const h = Math.max(36, toolbarHeight)
  const w = Math.max(120, toolbarWidth)
  const maxTop = Math.max(topBound, viewportHeight - margin - h)
  const aboveTop = anchor.top - h - gap
  const belowTop = anchor.bottom + gap

  let top: number
  let placement: 'above' | 'below'
  if (aboveTop >= topBound) {
    top = Math.min(aboveTop, maxTop)
    placement = 'above'
  } else if (belowTop + h <= viewportHeight - margin) {
    top = Math.max(topBound, belowTop)
    placement = 'below'
  } else {
    const spaceAbove = anchor.top - topBound
    const spaceBelow = viewportHeight - margin - anchor.bottom
    if (spaceAbove >= spaceBelow) {
      top = Math.min(maxTop, Math.max(topBound, aboveTop))
      placement = 'above'
    } else {
      top = Math.min(maxTop, Math.max(topBound, belowTop))
      placement = 'below'
    }
  }

  const maxLeft = Math.max(margin, viewportWidth - margin - w)
  const left = Math.min(maxLeft, Math.max(margin, anchor.centerX - w / 2))
  return { top: Math.round(top), left: Math.round(left), placement }
}
