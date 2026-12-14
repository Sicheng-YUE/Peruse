/** 连续滚动视图的页面布局计算（纯函数，便于测试） */

export const PAGE_GAP = 16
export const VIEW_PADDING = 16
export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
export const MIN_SCALE = ZOOM_STEPS[0]
export const MAX_SCALE = ZOOM_STEPS[ZOOM_STEPS.length - 1]

export interface PageSize {
  width: number
  height: number
}

/** 每页在滚动容器内的顶部偏移 */
export function pageOffsets(sizes: PageSize[], scale: number): number[] {
  const out: number[] = []
  let y = VIEW_PADDING
  for (const s of sizes) {
    out.push(y)
    y += s.height * scale + PAGE_GAP
  }
  return out
}

export function totalHeight(sizes: PageSize[], scale: number): number {
  if (sizes.length === 0) return 0
  const offs = pageOffsets(sizes, scale)
  return offs[offs.length - 1] + sizes[sizes.length - 1].height * scale + VIEW_PADDING
}

/** 视口上方 1/3 处落在哪一页（1 起）；不考虑滚动末端 */
export function pageAtScroll(offsets: number[], scrollTop: number, viewportHeight: number): number {
  if (offsets.length === 0) return 1
  const probe = scrollTop + viewportHeight / 3
  let lo = 0
  let hi = offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid] <= probe) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

export interface ScrollState {
  scrollTop: number
  viewportHeight: number
  /** 内容总高（scrollHeight） */
  contentHeight: number
}

/** 显式跳页目标：page 为用户要去的页，scrollTop 为实际能到达的（已按滚动上限截断）位置 */
export interface JumpTargetState {
  page: number
  scrollTop: number
  /** 平滑滚动已到达 scrollTop（动画结束） */
  arrived?: boolean
  /** 目标位置被滚动上限截断，标题到不了阅读线 */
  clamped?: boolean
}

/** 跳页时标题顶边落在视口顶下方的距离（scrollTopForPage 中的 8 + 24） */
export const JUMP_HEADING_INSET = 32
/** 阅读线：视口顶下方 READING_LINE px。标题顶边越过它即算读到该节；比跳页落点多 4px，跳到标题后该标题恰好算读到 */
export const READING_LINE = JUMP_HEADING_INSET + 4

/** 阅读位置：阅读线所在的页（1 起）与页内归一化 y（0–1，原点为页面顶部） */
export interface ReadingPosition {
  page: number
  y: number
}

/**
 * 阅读线所在的页内位置。已滚到底时阅读线取视口底边（末尾几个短章节到不了视口顶部）；
 * 阅读线落在页间空隙时算作上一页的末尾（y=1）。
 */
export function readingPosition(offsets: number[], sizes: PageSize[], scale: number, s: ScrollState): ReadingPosition {
  if (offsets.length === 0 || sizes.length !== offsets.length) return { page: 1, y: 0 }
  const max = maxScrollTop(s)
  const atBottom = max > 0 && s.scrollTop >= max - 1
  const line = s.scrollTop + (atBottom ? s.viewportHeight : READING_LINE)
  let i = 0
  while (i + 1 < offsets.length && offsets[i + 1] <= line) i++
  const h = sizes[i].height * scale
  const y = h > 0 ? Math.min(1, Math.max(0, (line - offsets[i]) / h)) : 0
  return { page: i + 1, y }
}

export function maxScrollTop(s: ScrollState): number {
  return Math.max(0, s.contentHeight - s.viewportHeight)
}

/**
 * 当前页（1 起），处理三种 pageAtScroll 无法覆盖的情况：
 *  1. 显式跳页目标仍有效（滚动停在或正驶向目标位置）→ 以目标页为准。跳到末几页时，
 *     目标位置会被滚动上限截断，探测点可能到不了目标页，必须信任目标；
 *  2. 已滚到底且没有跳页目标 → 末页（末页此时一定可见）；
 *  3. 内容短于视口（所有页都可见）→ 第 1 页。
 */
export function resolveCurrentPage(offsets: number[], s: ScrollState, target: JumpTargetState | null): number {
  const n = offsets.length
  if (n === 0) return 1
  if (target) return Math.min(Math.max(1, target.page), n)
  const max = maxScrollTop(s)
  if (max <= 0) return 1
  if (s.scrollTop >= max - 1) return n
  return pageAtScroll(offsets, s.scrollTop, s.viewportHeight)
}

/** 跳到第 page 页（1 起）；top 为页内归一化 y（0–1，原点左上），用于对准标题 */
export function scrollTopForPage(
  offsets: number[],
  sizes: PageSize[],
  scale: number,
  page: number,
  top: number | null = null,
): number {
  const i = Math.min(Math.max(1, Math.round(page)), offsets.length) - 1
  if (i < 0) return 0
  // 注意：返回值可能超过滚动上限，调用方用 clampScrollTop 截断后再作为跳页目标
  // 标题顶边落在视口顶下方 JUMP_HEADING_INSET（8 + 24）px
  const within = top !== null && top >= 0 && top <= 1 ? Math.max(0, top * sizes[i].height * scale - (JUMP_HEADING_INSET - 8)) : 0
  return Math.max(0, offsets[i] - 8 + within)
}

export function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(s * 1000) / 1000))
}

export function nextZoom(scale: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STEPS.find((z) => z > scale + 1e-3) ?? MAX_SCALE
  return [...ZOOM_STEPS].reverse().find((z) => z < scale - 1e-3) ?? MIN_SCALE
}

export function fitWidthScale(containerWidth: number, pageWidth: number): number {
  if (pageWidth <= 0 || containerWidth <= 0) return 1
  return clampScale((containerWidth - VIEW_PADDING * 2) / pageWidth)
}

export function clampScrollTop(top: number, s: ScrollState): number {
  return Math.min(Math.max(0, top), maxScrollTop(s))
}
