import type { PaperBlock } from '../api/types'

/**
 * 章节树与跳页解析。规则逐条照 docs/spec/api.md「NormalizedPaperDoc」：
 *  1. 先用标题块自身的页码；
 *  2. 其次用该章节或子章节中第一个有可靠页码的块（阅读顺序）；
 *  3. 再回退到最近有可靠页码的上级章节锚点；
 *  4. 整条路径都没有可靠页码：右栏定位章节，左栏保留当前页，显示“无坐标”。
 */

export interface SectionNode {
  id: string
  title: string
  level: number
  /** 在 blocks 中的下标（阅读顺序） */
  index: number
  page: number | null
  /** 标题块的 bbox 顶边（0–1），可用于在页内定位；无则 null */
  top: number | null
  children: SectionNode[]
  parentId: string | null
}

export type JumpSource = 'heading' | 'section' | 'ancestor'

export type JumpTarget =
  | { kind: 'page'; page: number; top: number | null; source: JumpSource; viaId: string }
  | { kind: 'none' }

/** 去掉 Markdown 标题前缀与首尾空白，保留 LaTeX 原文 */
export function headingText(markdown: string): string {
  return markdown.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim() || '（无标题）'
}

/** 去掉标题开头已由 `number` 表达的重复章节号（避免展示成 "§1 1 INTRODUCTION"） */
export function stripSectionNumber(title: string, number: string | null | undefined): string {
  const trimmed = title.trim()
  if (!number) return trimmed
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return trimmed.replace(new RegExp(`^${escaped}(?:[.)]|\\s)+`), '').trim() || trimmed
}

export function formatSectionLabel(sec: { number: string | null | undefined; title: string }): string {
  const cleanTitle = stripSectionNumber(sec.title, sec.number)
  return sec.number ? `§${sec.number} ${cleanTitle}` : cleanTitle
}

function validPage(p: number | null | undefined): p is number {
  return typeof p === 'number' && Number.isInteger(p) && p >= 1
}

export interface SectionIndex {
  roots: SectionNode[]
  byId: Map<string, SectionNode>
  /** 按阅读顺序的所有节点 */
  flat: SectionNode[]
}

export function buildSectionTree(blocks: PaperBlock[]): SectionIndex {
  const byId = new Map<string, SectionNode>()
  const roots: SectionNode[] = []
  const flat: SectionNode[] = []

  blocks.forEach((b, index) => {
    if (b.type !== 'heading') return
    const path = b.section_path
    // 契约：标题自身 ID 是其 section_path 最后一项；容错：缺失时自行补上
    const parentPath = path[path.length - 1] === b.block_id ? path.slice(0, -1) : path
    let parentId: string | null = null
    for (let i = parentPath.length - 1; i >= 0; i--) {
      if (byId.has(parentPath[i])) {
        parentId = parentPath[i]
        break
      }
    }
    const node: SectionNode = {
      id: b.block_id,
      title: headingText(b.markdown_latex),
      level: b.heading_level ?? Math.max(1, parentPath.length + 1),
      index,
      page: validPage(b.page) ? b.page : null,
      top: validPage(b.page) && b.bbox ? b.bbox[1] : null,
      children: [],
      parentId,
    }
    byId.set(node.id, node)
    flat.push(node)
    if (parentId) byId.get(parentId)!.children.push(node)
    else roots.push(node)
  })

  return { roots, byId, flat }
}

/** 块是否属于以 sectionId 为根的章节（含子章节） */
function inSection(block: PaperBlock, sectionId: string): boolean {
  return block.section_path.includes(sectionId)
}

function ownAnchor(
  node: SectionNode,
  blocks: PaperBlock[],
): { page: number; top: number | null; source: 'heading' | 'section' } | null {
  if (node.page !== null) return { page: node.page, top: node.top, source: 'heading' }
  for (let i = node.index + 1; i < blocks.length; i++) {
    const b = blocks[i]
    if (!inSection(b, node.id)) continue
    if (validPage(b.page)) return { page: b.page, top: b.bbox ? b.bbox[1] : null, source: 'section' }
  }
  return null
}

export function resolveJumpTarget(sectionId: string, blocks: PaperBlock[], index: SectionIndex): JumpTarget {
  const node = index.byId.get(sectionId)
  if (!node) return { kind: 'none' }
  const own = ownAnchor(node, blocks)
  if (own) return { kind: 'page', page: own.page, top: own.top, source: own.source, viaId: node.id }
  let parentId = node.parentId
  while (parentId) {
    const parent = index.byId.get(parentId)!
    const anchor = ownAnchor(parent, blocks)
    if (anchor) return { kind: 'page', page: anchor.page, top: anchor.top, source: 'ancestor', viaId: parent.id }
    parentId = parent.parentId
  }
  return { kind: 'none' }
}

/**
 * 当前页对应的章节（用于右栏高亮“你在这里”）：阅读顺序中最后一个锚点页 ≤ 当前页的节点。
 * 只看有自身锚点的节点，避免回退锚点造成误高亮。
 */
export function activeSectionForPage(page: number, blocks: PaperBlock[], index: SectionIndex): string | null {
  let active: string | null = null
  for (const node of index.flat) {
    const a = ownAnchor(node, blocks)
    if (!a) continue
    if (a.page <= page) active = node.id
  }
  return active
}

/**
 * 按页内阅读位置判定“当前位置”章节（联调 N2、复核必须改 2）：阅读顺序中最后一个锚点 (页, 顶边) 不晚于阅读位置的节点。
 * 锚点没有 bbox 时按该页顶部（0）计。只按页码判定会在同一页有多个标题时提前高亮下面的标题。
 */
export function activeSectionAtPosition(pos: { page: number; y: number }, blocks: PaperBlock[], index: SectionIndex): string | null {
  let active: string | null = null
  let first: string | null = null
  for (const node of index.flat) {
    const a = ownAnchor(node, blocks)
    if (!a) continue
    const top = a.top ?? 0
    first ??= node.id
    if (a.page < pos.page || (a.page === pos.page && top <= pos.y + 1e-6)) active = node.id
  }
  // 阅读位置还在第一个章节标题之前（首屏的题目、作者区）：高亮第一个章节
  return active ?? first
}

/** 节点及其全部祖先 ID（用于展开） */
export function ancestorsOf(id: string, index: SectionIndex): string[] {
  const out: string[] = []
  let cur = index.byId.get(id)?.parentId ?? null
  while (cur) {
    out.push(cur)
    cur = index.byId.get(cur)?.parentId ?? null
  }
  return out
}
