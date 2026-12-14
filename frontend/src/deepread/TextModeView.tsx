import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { PaperBlock } from '../api/types'
import type { Equation, Figure, Structure, Table } from '../api/v02Types'
import { Markdown } from '../guide/Markdown'
import { MathView } from '../guide/Math'
import type { ResolvedSymbol } from './layout'
import { SymbolChip, SymbolPopover } from './SymbolPopover'
import { TableGridView } from './TableGridView'

export interface ReaderTypographyPrefs {
  fontSize: number
  sheetWidth: number
  fontFamily: 'serif' | 'sans'
}

export interface TextModeViewProps {
  blocks: PaperBlock[]
  blocksById: Map<string, PaperBlock>
  structure: Structure | null
  totalPages: number
  activeBlockId: string
  activeSectionId: string
  flashingBlockId: string | null
  highlightedCellId: string | null
  highlightToken: number
  forcedBlockIds?: string[]
  searchHitBlockId?: string | null
  typography?: ReaderTypographyPrefs
  symbolByBlock: Map<string, ResolvedSymbol[]>
  activeSymbolKey: string | null
  onSelectBlock: (blockId: string, sectionId?: string) => void
  onSelectSymbol: (symbolKey: string | null) => void
  onJumpToSection: (sectionId: string) => void
  onJumpToBlock: (blockId: string, originLabel: string) => void
  onInvalidAnchor: (msg: string) => void
  onOpenPdfPage: (page: number) => void
}

interface SectionGroup {
  key: string
  sectionId: string | null
  title: string | null
  blocks: PaperBlock[]
  estimatedHeight: number
}

const VIRTUALIZE_THRESHOLD = 200

function isTinyDecorativeFigure(block: PaperBlock, fig: Figure | undefined): boolean {
  if (block.type !== 'figure') return false
  if (fig?.number || (fig?.caption && fig.caption.trim().length > 0)) return false
  const cleanedMd = block.markdown_latex.replace(/<!--\s*image\s*-->/gi, '').trim()
  if (cleanedMd.length > 0) return false
  const bbox = fig?.bbox ?? block.bbox
  if (!bbox || bbox.length < 4) return false
  const w = Math.max(0, bbox[2] - bbox[0])
  const h = Math.max(0, bbox[3] - bbox[1])
  return w * h < 0.008 || (w < 0.075 && h < 0.04) || h < 0.022 || w < 0.045
}

function stripHeadingHashes(md: string): string {
  return md.replace(/^\s*#{1,6}\s+/, '').trim()
}

function isUndecodedFormula(eq: Equation | undefined, block: PaperBlock): boolean {
  if (eq) {
    if (eq.decoded === false || !eq.latex) return true
    if (eq.latex.includes('formula-not-decoded')) return true
    return false
  }
  const raw = block.markdown_latex.trim()
  return !raw || raw.includes('formula-not-decoded')
}

function cleanDisplayLatex(raw: string): string {
  return raw
    .trim()
    .replace(/^\$\$\s*/, '')
    .replace(/\s*\$\$$/, '')
    .replace(/^\$\s*/, '')
    .replace(/\s*\$$/, '')
    .trim()
}

function estimateBlockHeight(block: PaperBlock): number {
  if (block.type === 'figure') return 320
  if (block.type === 'table') return 260
  if (block.type === 'equation') return 88
  if (block.type === 'heading') return 48
  const lines = Math.max(1, Math.ceil(block.markdown_latex.length / 85))
  return Math.max(44, lines * 26 + 20)
}

interface VirtualSectionProps {
  group: SectionGroup
  virtualized: boolean
  forceMounted: boolean
  renderBlocks: (blocks: PaperBlock[]) => React.ReactNode
}

function VirtualSection({ group, virtualized, forceMounted, renderBlocks }: VirtualSectionProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(!virtualized || forceMounted)

  useEffect(() => {
    if (!virtualized || forceMounted) return
    if (typeof IntersectionObserver === 'undefined') {
      return
    }
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setInView(entry.isIntersecting)
        }
      },
      { rootMargin: '900px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [virtualized, forceMounted])

  const shouldRender = !virtualized || forceMounted || inView || typeof IntersectionObserver === 'undefined'

  return (
    <div
      ref={ref}
      className="paper-section-group"
      data-section-group={group.key}
      data-virtualized={virtualized && !shouldRender ? 'placeholder' : 'mounted'}
      style={!shouldRender ? { minHeight: group.estimatedHeight } : undefined}
    >
      {shouldRender ? (
        renderBlocks(group.blocks)
      ) : (
        <div className="paper-section-placeholder" aria-hidden="true">
          {group.title ?? '加载章节内容…'}
        </div>
      )}
    </div>
  )
}

/**
 * 排版原文视图（规格 §3.3 & §10 M6）：
 * - 仅渲染 role=body 的 blocks（figure_label、page_furniture 已在上游过滤）
 * - 正文/标题使用 Markdown + KaTeX 渲染
 * - 图使用裁图（合并子图去重，图内标签块不渲染），无裁图时显示图注与「在 PDF 中查看」
 * - 表使用 TableGridView 渲染 HTML 网格，单元格可单独高亮
 * - 未解码公式使用公式裁图，已解码公式使用 KaTeX + 可点击符号芯片
 * - 章节目录可折叠；长论文（200+/500+ 块）按章节虚拟化，图片懒加载
 */
/**
 * 图的裁图框：没有裁图、或裁图地址加载失败时，都退化为「暂无裁图」+「在 PDF 中查看 p.N」（§6.2）；
 * 图注由外层 figcaption 照常显示。
 */
function FigureCropBox({
  crop,
  alt,
  page,
  onOpenPdfPage,
}: {
  crop: { url: string } | null
  alt: string
  page: number | null | undefined
  onOpenPdfPage: (page: number) => void
}) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)
  if (crop && brokenUrl !== crop.url) {
    return (
      <div className="paper-figure-box">
        <img src={crop.url} alt={alt} loading="lazy" decoding="async" onError={() => setBrokenUrl(crop.url)} />
      </div>
    )
  }
  return (
    <div className="paper-figure-fallback">
      <span>{crop ? '裁图加载失败' : '暂无裁图'}</span>
      {page && (
        <button
          type="button"
          className="cite-link"
          onClick={(e) => {
            e.stopPropagation()
            onOpenPdfPage(page)
          }}
        >
          在 PDF 中查看 p.{page}
        </button>
      )}
    </div>
  )
}

export function TextModeView({
  blocks,
  blocksById,
  structure,
  totalPages,
  activeBlockId,
  flashingBlockId,
  highlightedCellId,
  highlightToken,
  forcedBlockIds = [],
  searchHitBlockId = null,
  typography,
  symbolByBlock,
  activeSymbolKey,
  onSelectBlock,
  onSelectSymbol,
  onJumpToBlock,
  onInvalidAnchor,
  onOpenPdfPage,
}: TextModeViewProps) {

  const { figureByBlock, primaryFigureBlockIds, suppressedCaptionIds } = useMemo(() => {
    const map = new Map<string, Figure>()
    const primary = new Set<string>()
    const captions = new Set<string>()
    for (const f of structure?.figures ?? []) {
      const firstBid = f.block_ids[0] ?? f.caption_block_id
      if (firstBid) primary.add(firstBid)
      for (const bid of f.block_ids) map.set(bid, f)
      if (f.caption_block_id) {
        map.set(f.caption_block_id, f)
        if (f.block_ids.length > 0 && f.caption_block_id !== firstBid) {
          captions.add(f.caption_block_id)
        }
      }
    }
    return { figureByBlock: map, primaryFigureBlockIds: primary, suppressedCaptionIds: captions }
  }, [structure])

  const tableByBlock = useMemo(() => {
    const map = new Map<string, Table>()
    for (const t of structure?.tables ?? []) {
      map.set(t.block_id, t)
    }
    return map
  }, [structure])

  const eqByBlock = useMemo(() => {
    const map = new Map<string, Equation>()
    for (const eq of structure?.equations ?? []) {
      map.set(eq.equation_id, eq)
    }
    return map
  }, [structure])

  // 按章节分组以支持长论文按章节虚拟化
  const sectionGroups = useMemo<SectionGroup[]>(() => {
    if (blocks.length === 0) return []
    const groups: SectionGroup[] = []
    let current: SectionGroup = {
      key: 'sec-preamble',
      sectionId: null,
      title: null,
      blocks: [],
      estimatedHeight: 0,
    }
    for (const b of blocks) {
      if (b.type === 'heading' && current.blocks.length > 0) {
        groups.push(current)
        current = {
          key: `sec-${b.block_id}`,
          sectionId: b.block_id,
          title: stripHeadingHashes(b.markdown_latex),
          blocks: [],
          estimatedHeight: 0,
        }
      } else if (b.type === 'heading' && current.blocks.length === 0) {
        current.key = `sec-${b.block_id}`
        current.sectionId = b.block_id
        current.title = stripHeadingHashes(b.markdown_latex)
      }
      current.blocks.push(b)
      current.estimatedHeight += estimateBlockHeight(b)
    }
    if (current.blocks.length > 0) groups.push(current)
    return groups
  }, [blocks])

  const virtualized = blocks.length >= VIRTUALIZE_THRESHOLD

  // 找出包含 activeBlockId / flashingBlockId / highlightedCell 所在表的章节索引，确保强制挂载
  const forcedGroupIndices = useMemo(() => {
    const set = new Set<number>([0])
    const tableBlockForCell = highlightedCellId
      ? structure?.tables.find((t) => t.grid?.cells.some((c) => c.cell_id === highlightedCellId))?.block_id ?? null
      : null
    const targetIds = new Set(
      [activeBlockId, flashingBlockId, tableBlockForCell, searchHitBlockId, ...forcedBlockIds].filter(
        (x): x is string => Boolean(x),
      ),
    )
    for (const id of [...targetIds]) {
      const fig = figureByBlock.get(id)
      const primary = fig?.block_ids[0] ?? fig?.caption_block_id
      if (primary) targetIds.add(primary)
    }
    sectionGroups.forEach((g, idx) => {
      if (g.blocks.some((b) => targetIds.has(b.block_id))) {
        set.add(idx)
        if (idx > 0) set.add(idx - 1)
        if (idx + 1 < sectionGroups.length) set.add(idx + 1)
      }
    })
    return set
  }, [sectionGroups, activeBlockId, flashingBlockId, highlightedCellId, searchHitBlockId, forcedBlockIds, structure, figureByBlock])

  // 记录每个 block 在全局中的前一页页码，用于在虚拟化分段中仍准确显示页码分割线
  const prevPageByBlockId = useMemo(() => {
    const map = new Map<string, number | null>()
    let prev: number | null = null
    for (const b of blocks) {
      map.set(b.block_id, prev)
      if (b.page !== null) prev = b.page
    }
    return map
  }, [blocks])

  const renderBlocks = (slice: PaperBlock[], isPreamble = false) =>
    slice.map((block, sliceIdx) => {
      // 跳过合并子图的重复 figure 块、微小装饰图标及已随图注渲染的独立 caption 块
      const fig = figureByBlock.get(block.block_id)
      if (block.type === 'figure' && fig && !primaryFigureBlockIds.has(block.block_id)) {
        return null
      }
      if (isTinyDecorativeFigure(block, fig)) {
        return null
      }
      if (block.type === 'caption' && suppressedCaptionIds.has(block.block_id)) {
        return null
      }
      if (
        block.type === 'paragraph' &&
        block.markdown_latex.replace(/<!--\s*image\s*-->/gi, '').trim() === ''
      ) {
        return null
      }

      const prevPage = prevPageByBlockId.get(block.block_id) ?? null
      const showDivider = block.page !== null && block.page !== prevPage && !(isPreamble && sliceIdx === 0 && block.page === 1)
      const isMastheadTitle = isPreamble && sliceIdx === 0 && block.type === 'paragraph' && block.page === 1 && block.markdown_latex.trim().length <= 240
      const isMastheadMeta = isPreamble && !isMastheadTitle && block.type === 'paragraph' && block.page === 1
      const tab = tableByBlock.get(block.block_id)
      const eq = eqByBlock.get(block.block_id)
      const eqSymbols = block.type === 'equation' ? (symbolByBlock.get(block.block_id) ?? []) : []
      const activeEqSymbol =
        activeSymbolKey && eqSymbols.length > 0
          ? eqSymbols.find((s) => s.key === activeSymbolKey) ?? null
          : null

      const isCellTargetHere = Boolean(
        highlightedCellId && tab?.grid?.cells.some((c) => c.cell_id === highlightedCellId),
      )
      const isBlockHighlighted = block.block_id === activeBlockId && !isCellTargetHere
      const isFlashing = block.block_id === flashingBlockId && !isCellTargetHere
      const isSearchHit = block.block_id === searchHitBlockId

      return (
        <React.Fragment key={block.block_id}>
          {showDivider && (
            <div className="paper-page-divider">
              <span>
                Page {block.page}
                {totalPages ? ` / ${totalPages}` : ''}
              </span>
            </div>
          )}
          <div
            id={`paper-block-${block.block_id}`}
            data-block-id={block.block_id}
            data-block-type={block.type}
            data-page={block.page ?? 1}
            className={`paper-block${isBlockHighlighted ? ' highlighted' : ''}${isFlashing ? ' flash-highlight' : ''}${isSearchHit ? ' search-hit' : ''}${isMastheadTitle ? ' paper-masthead-title-block' : ''}${isMastheadMeta ? ' paper-masthead-meta-block' : ''}`}
            onClick={() => {
              onSelectBlock(block.block_id, block.section_path[block.section_path.length - 1] ?? block.section_path[0])
            }}
          >
            {block.type === 'heading' && (
              <h3 className={`paper-heading level-${block.heading_level ?? 2}`}>
                <Markdown text={stripHeadingHashes(block.markdown_latex)} inline />
              </h3>
            )}

            {block.type === 'paragraph' && (
              <div className={isMastheadTitle ? 'paper-masthead-title' : isMastheadMeta ? 'paper-masthead-meta' : 'paper-prose'}>
                <Markdown text={block.markdown_latex} />
              </div>
            )}

            {block.type === 'caption' && (
              <div className="paper-caption">
                <Markdown text={block.markdown_latex} inline />
              </div>
            )}

            {block.type === 'equation' && (
              <div className="paper-equation-wrap" data-equation-id={block.block_id}>
                <div className="paper-equation">
                  <div className="paper-equation-body">
                    {isUndecodedFormula(eq, block) ? (
                      eq?.crop ? (
                        <div className="paper-figure-box paper-eq-crop" data-testid={`eq-crop-${block.block_id}`}>
                          <img
                            src={eq.crop.url}
                            alt={`公式 ${eq.number ?? block.block_id}`}
                            loading="lazy"
                            decoding="async"
                          />
                        </div>
                      ) : (
                        <span className="paper-eq-fallback">公式未解码（无裁图）</span>
                      )
                    ) : (
                      <MathView
                        tex={cleanDisplayLatex(eq?.latex ?? block.markdown_latex)}
                        display
                      />
                    )}
                  </div>
                  {eq?.number && (
                    <span className="paper-equation-num" style={{ color: 'var(--fg-muted)' }}>
                      {eq.number}
                    </span>
                  )}
                </div>

                {eqSymbols.length > 0 && (
                  <div className="symbol-row" style={{ marginTop: 8 }} data-testid={`eq-symbols-${block.block_id}`}>
                    <span style={{ fontSize: 14, color: 'var(--fg-muted)' }}>点击符号速查：</span>
                    {eqSymbols.map((sym) => (
                      <SymbolChip
                        key={sym.key}
                        symbol={sym}
                        active={activeSymbolKey === sym.key}
                        onClick={() => onSelectSymbol(activeSymbolKey === sym.key ? null : sym.key)}
                      />
                    ))}
                  </div>
                )}

                {activeEqSymbol && (
                  <div style={{ marginTop: 8 }}>
                    <SymbolPopover
                      symbol={activeEqSymbol}
                      blocksById={blocksById}
                      structure={structure}
                      onJumpToBlock={onJumpToBlock}
                      onInvalidAnchor={onInvalidAnchor}
                      onClose={() => onSelectSymbol(null)}
                    />
                  </div>
                )}
              </div>
            )}

            {block.type === 'figure' && (
              <figure style={{ margin: 0 }} data-figure-id={fig?.figure_id ?? block.block_id}>
                <FigureCropBox
                  crop={fig?.crop ?? null}
                  alt={fig?.caption ?? fig?.label ?? block.markdown_latex}
                  page={fig?.page ?? block.page}
                  onOpenPdfPage={onOpenPdfPage}
                />
                {(fig?.label || fig?.caption) && (
                  <figcaption className="paper-caption">
                    {fig.label ? <strong>{fig.label}: </strong> : null}
                    {fig.caption ?? ''}
                  </figcaption>
                )}
              </figure>
            )}

            {block.type === 'table' &&
              (tab ? (
                <TableGridView
                  table={tab}
                  highlightedCellId={isCellTargetHere ? highlightedCellId : null}
                  highlightToken={highlightToken}
                  onOpenPdfPage={onOpenPdfPage}
                />
              ) : (
                <div className="paper-prose">
                  <Markdown text={block.markdown_latex} />
                </div>
              ))}
          </div>
        </React.Fragment>
      )
    })

  const sheetStyle: React.CSSProperties = typography
    ? ({
        '--reader-font-size': `${typography.fontSize}px`,
        '--reader-sheet-width': `${typography.sheetWidth}px`,
        '--reader-font-family': typography.fontFamily === 'sans' ? 'var(--font-sans)' : 'var(--font-serif)',
      } as React.CSSProperties)
    : {}

  return (
    <div className="text-mode-container" style={sheetStyle}>
      <article className="paper-sheet" data-virtualized-mode={virtualized ? 'section' : 'flat'}>
        {sectionGroups.map((group, idx) => (
          <VirtualSection
            key={group.key}
            group={group}
            virtualized={virtualized}
            forceMounted={forcedGroupIndices.has(idx)}
            renderBlocks={(slice) => renderBlocks(slice, group.key === 'sec-preamble')}
          />
        ))}
      </article>
    </div>
  )
}
