import { useEffect, useMemo, useRef, useState } from 'react'
import { useApi } from '../api/context'
import type { AdaptiveWidgetId, AdaptiveWorkspacePlan, BlockLensEntry } from '../api/adaptiveTypes'
import type { PaperBlock } from '../api/types'
import type { CardsView, HotspotsContent, SectionUnit, Structure } from '../api/v02Types'
import { AdaptiveIcon, type AdaptiveIconName } from '../components/AdaptiveIcon'
import { MathView } from '../guide/Math'
import { formatSectionLabel } from '../lib/sectionTree'
import { isBlockValid, type ResolvedSymbol } from './layout'

export interface SectionMorphLensProps {
  paperId?: string
  structure: Structure | null
  cardsView: CardsView | null
  adaptivePlan: AdaptiveWorkspacePlan | null
  blocksById: Map<string, PaperBlock>
  activeBlockId: string
  activeSection: SectionUnit | null
  relatedSymbols: ResolvedSymbol[]
  onJumpToBlock: (blockId: string, originLabel: string) => void
  onOpenWidgetTab: (tabId: AdaptiveWidgetId) => void
}

type LiveLensKind = 'formula' | 'table' | 'figure' | 'failure' | 'narrative'

const LENS_META: Record<LiveLensKind, { icon: AdaptiveIconName; label: string; tone: string }> = {
  formula: { icon: 'sigma', label: '公式拆解镜头', tone: 'formula' },
  table: { icon: 'table', label: '数据表格镜头', tone: 'table' },
  figure: { icon: 'image', label: '图解看点镜头', tone: 'figure' },
  failure: { icon: 'alert', label: '局限避坑镜头', tone: 'failure' },
  narrative: { icon: 'book', label: '白话导读镜头', tone: 'narrative' },
}

function decodeHtmlEntities(raw: string): string {
  return (raw ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

export function SectionMorphLens({
  paperId,
  structure,
  cardsView,
  adaptivePlan,
  blocksById,
  activeBlockId,
  activeSection,
  relatedSymbols,
  onJumpToBlock,
  onOpenWidgetTab,
}: SectionMorphLensProps) {
  const client = useApi()
  const [deepOpen, setDeepOpen] = useState(true)
  const [activeEqTok, setActiveEqTok] = useState(0)
  const [autoBlockMode, setAutoBlockMode] = useState(false)
  const [localBlockLenses, setLocalBlockLenses] = useState<Record<string, BlockLensEntry>>({})
  const [loadingBlockId, setLoadingBlockId] = useState<string | null>(null)
  const [blockError, setBlockError] = useState<string | null>(null)
  const inflightRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    setLocalBlockLenses({})
    setBlockError(null)
    inflightRef.current.clear()
  }, [paperId])

  const activeBlock = blocksById.get(activeBlockId) ?? null
  const secId = activeSection?.section_id ?? ''
  const secLens = secId && adaptivePlan?.section_lenses ? adaptivePlan.section_lenses[secId] : undefined
  const secTitle = activeSection ? formatSectionLabel(activeSection) : '正文'

  const activeBlockLens: BlockLensEntry | null =
    localBlockLenses[activeBlockId] ?? adaptivePlan?.block_lenses?.[activeBlockId] ?? null

  const matchedEquation = useMemo(() => {
    const labEqs = adaptivePlan?.widgets.equation_lab?.equations ?? []
    const exactLab = labEqs.find((e) => e.equation_id === activeBlockId || e.anchor_block_id === activeBlockId)
    if (exactLab) return { kind: 'lab' as const, entry: exactLab }
    const structEq = structure?.equations.find(
      (e) => e.equation_id === activeBlockId && (e.latex?.trim().length ?? 0) >= 6,
    )
    if (structEq) return { kind: 'raw' as const, eq: structEq }
    if (activeBlock?.type === 'equation' && activeBlock.markdown_latex?.trim()) {
      return { kind: 'block' as const, tex: activeBlock.markdown_latex.trim() }
    }
    return null
  }, [adaptivePlan, structure, activeBlockId, activeBlock])

  const matchedTable = useMemo(() => {
    return structure?.tables.find((t) => t.block_id === activeBlockId) ?? null
  }, [structure, activeBlockId])

  const matchedFigure = useMemo(() => {
    return (
      structure?.figures.find((f) => f.block_ids.includes(activeBlockId) || f.caption_block_id === activeBlockId) ??
      null
    )
  }, [structure, activeBlockId])

  const figLens = matchedFigure ? adaptivePlan?.figure_lenses?.[matchedFigure.figure_id] ?? null : null
  const tabLens = matchedTable ? adaptivePlan?.table_lenses?.[matchedTable.table_id] ?? null : null

  const isFailureContext = useMemo(() => {
    const hay = `${secTitle} ${activeBlock?.markdown_latex?.slice(0, 120) ?? ''}`.toLowerCase()
    return /limit|error|fail|bottleneck|caveat|discussion|weakness|局限|失败|瓶颈|不足|错误/.test(hay)
  }, [secTitle, activeBlock])

  const lensKind: LiveLensKind = useMemo(() => {
    if (matchedEquation) return 'formula'
    if (matchedTable) return 'table'
    if (matchedFigure) return 'figure'
    if (isFailureContext && adaptivePlan?.widgets.failure_anatomy?.items?.length) return 'failure'
    if (relatedSymbols.length >= 2 && adaptivePlan?.widgets.equation_lab?.equations?.length) {
      const secEq = adaptivePlan.widgets.equation_lab.equations.find((e) =>
        blocksById.get(e.anchor_block_id)?.section_path.includes(secId),
      )
      if (secEq) return 'formula'
    }
    return 'narrative'
  }, [matchedEquation, matchedTable, matchedFigure, isFailureContext, adaptivePlan, relatedSymbols, blocksById, secId])

  const triggerExplainBlock = (bid: string) => {
    if (!paperId || !bid || !client.explainAdaptiveBlock) return
    if (localBlockLenses[bid] || adaptivePlan?.block_lenses?.[bid] || inflightRef.current.has(bid)) return
    inflightRef.current.add(bid)
    setLoadingBlockId(bid)
    setBlockError(null)
    void client
      .explainAdaptiveBlock(paperId, bid)
      .then((entry) => {
        setLocalBlockLenses((prev) => ({ ...prev, [bid]: entry }))
      })
      .catch(() => {
        setBlockError('该段即时解读暂时不可用，请重试')
      })
      .finally(() => {
        inflightRef.current.delete(bid)
        setLoadingBlockId((cur) => (cur === bid ? null : cur))
      })
  }

  // Auto-explain uncached figure/table immediately, or any paragraph when autoBlockMode is enabled
  useEffect(() => {
    if (!paperId || !activeBlockId || !client.explainAdaptiveBlock) return
    if (activeBlockLens) return
    const needsAutoFig = lensKind === 'figure' && !figLens
    const needsAutoTab = lensKind === 'table' && !tabLens
    const needsAutoPara = autoBlockMode && lensKind === 'narrative' && (activeBlock?.markdown_latex?.trim().length ?? 0) > 40
    if (!needsAutoFig && !needsAutoTab && !needsAutoPara) return
    const timer = window.setTimeout(() => {
      triggerExplainBlock(activeBlockId)
    }, needsAutoFig || needsAutoTab ? 220 : 650)
    return () => window.clearTimeout(timer)
  }, [paperId, activeBlockId, lensKind, figLens, tabLens, activeBlockLens, autoBlockMode])

  const quickLandmarks = useMemo(() => {
    const items: Array<{ icon: AdaptiveIconName; label: string; blockId: string }> = []
    const firstEq = adaptivePlan?.widgets.equation_lab?.equations?.[0]?.anchor_block_id
    if (firstEq && isBlockValid(firstEq, blocksById)) {
      items.push({ icon: 'sigma', label: '核心公式', blockId: firstEq })
    }
    const firstTab =
      structure?.tables.find((t) => (t.grid?.cells?.length ?? 0) > 12)?.block_id ?? structure?.tables[0]?.block_id
    if (firstTab && isBlockValid(firstTab, blocksById)) {
      items.push({ icon: 'table', label: '主实验表', blockId: firstTab })
    }
    const heroFigObj =
      structure?.figures.find((f) => f.figure_id === structure.hero_figure_id) ?? structure?.figures[0]
    const heroFig = heroFigObj?.block_ids[0] ?? heroFigObj?.caption_block_id ?? null
    if (heroFig && isBlockValid(heroFig, blocksById)) {
      items.push({ icon: 'image', label: '核心主图', blockId: heroFig })
    }
    const failSec = structure?.sections.find((s) => /limit|error|fail|discuss|conclusion/i.test(s.title))?.section_id
    if (failSec && isBlockValid(failSec, blocksById)) {
      items.push({ icon: 'alert', label: '局限复盘', blockId: failSec })
    }
    return items.slice(0, 4)
  }, [adaptivePlan, structure, blocksById])

  const meta = LENS_META[lensKind]

  const tablePreviewRows = useMemo(() => {
    if (!matchedTable?.grid?.cells?.length) return []
    const byRow = new Map<number, Array<{ col: number; text: string }>>()
    for (const c of matchedTable.grid.cells) {
      const txt = decodeHtmlEntities(c.text ?? '')
      if (!txt) continue
      const arr = byRow.get(c.row) ?? []
      arr.push({ col: c.col, text: txt })
      byRow.set(c.row, arr)
    }
    return [...byRow.entries()]
      .sort((a, b) => a[0] - b[0])
      .slice(0, 5)
      .map(([, cols]) =>
        cols
          .sort((a, b) => a.col - b.col)
          .slice(0, 4)
          .map((c) => c.text),
      )
  }, [matchedTable])

  const figHotspots = useMemo(() => {
    if (!matchedFigure || !cardsView) return null
    const key = `hotspots:${matchedFigure.figure_id}` as const
    return (cardsView.cards[key]?.result?.content as HotspotsContent | undefined) ?? null
  }, [matchedFigure, cardsView])

  const bestChartTab: AdaptiveWidgetId | null = useMemo(() => {
    const rec = adaptivePlan?.recommended_tabs ?? []
    const chart = rec.find(
      (t) => t.id === 'metric_gap' || t.id === 'slope_chart' || t.id === 'ablation_lab' || t.id === 'clinical_cohort',
    )
    return chart?.id ?? null
  }, [adaptivePlan])

  const secEqFallback = useMemo(() => {
    if (matchedEquation?.kind === 'lab') return matchedEquation.entry
    return (
      adaptivePlan?.widgets.equation_lab?.equations.find((e) =>
        blocksById.get(e.anchor_block_id)?.section_path.includes(secId),
      ) ?? null
    )
  }, [matchedEquation, adaptivePlan, blocksById, secId])

  const isLoadingThisBlock = loadingBlockId === activeBlockId
  const cleanFigCaption = matchedFigure?.caption ? decodeHtmlEntities(matchedFigure.caption) : ''
  const cleanTabCaption = matchedTable?.caption ? decodeHtmlEntities(matchedTable.caption) : ''

  return (
    <section className={`xw-morph-section tone-${meta.tone}`} data-testid="section-morph-lens" data-lens-kind={lensKind}>
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className={`xw-kicker-dot${lensKind === 'failure' ? ' signal' : ''}`} />
          <AdaptiveIcon name={meta.icon} size={12.5} />
          <span>{meta.label}</span>
        </span>
        <span className="xw-morph-sec" title={secTitle}>
          {secTitle}
        </span>
      </div>

      {/* 1. FORMULA LENS */}
      {lensKind === 'formula' && (
        <div className="xw-morph-body xw-morph-enter" key="morph-formula">
          {secEqFallback ? (
            <>
              <h3 className="xw-editorial-lead">{secEqFallback.beginner_analogy}</h3>
              <div className="xw-eq-rail compact">
                <MathView
                  tex={secEqFallback.latex
                    .replace(/\s*&\s*&\s*\(\s*\d+\s*\)\s*$/g, '')
                    .replace(/\s*&\s*=/g, ' =')
                    .replace(/&/g, ' ')
                    .trim()}
                  display
                />
              </div>
              {secEqFallback.tokens.length > 0 && (
                <>
                  <div className="xw-token-strip">
                    {secEqFallback.tokens.map((tk, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className={`xw-eq-tok compact${activeEqTok % secEqFallback.tokens.length === idx ? ' active' : ''}${tk.highlight ? ' signal' : ''}`}
                        onClick={() => setActiveEqTok(idx)}
                      >
                        {tk.token}
                      </button>
                    ))}
                  </div>
                  <div
                    className={`xw-note-line${secEqFallback.tokens[activeEqTok % secEqFallback.tokens.length]?.highlight ? ' signal' : ''}`}
                  >
                    <div className="xw-note-title">
                      {secEqFallback.tokens[activeEqTok % secEqFallback.tokens.length]?.role}
                    </div>
                    <p className="xw-note-body">
                      {secEqFallback.tokens[activeEqTok % secEqFallback.tokens.length]?.plain}
                    </p>
                  </div>
                </>
              )}
              <button
                type="button"
                className="xw-ghost-link xw-morph-cta-link"
                onClick={() => onOpenWidgetTab('equation_lab')}
              >
                <span>打开完整公式解剖台（维度流与直觉滑块）</span>
                <AdaptiveIcon name="arrow-right" size={12.5} />
              </button>
            </>
          ) : (
            <p className="xw-editorial-sub">检测到当前位置为公式块，可切换至公式解剖台深入拆解。</p>
          )}
        </div>
      )}

      {/* 2. TABLE LENS (100% 中文解读 + 表格速览) */}
      {lensKind === 'table' && matchedTable && (
        <div className="xw-morph-body">
          <h3 className="xw-editorial-lead">
            {tabLens?.title_zh
              ? `${matchedTable.label ?? matchedTable.table_id} · ${tabLens.title_zh}`
              : activeBlockLens?.title_zh
                ? `${matchedTable.label ?? matchedTable.table_id} · ${activeBlockLens.title_zh}`
                : `${matchedTable.label ?? matchedTable.table_id} · 表格中文解读`}
          </h3>
          {(tabLens?.beginner_takeaway || activeBlockLens?.beginner_takeaway) ? (
            <p className="xw-editorial-sub">{tabLens?.beginner_takeaway ?? activeBlockLens?.beginner_takeaway}</p>
          ) : isLoadingThisBlock ? (
            <p className="xw-editorial-sub">正在生成这张表的中文白话解读…</p>
          ) : null}

          {(tabLens?.key_finding || activeBlockLens?.deep_insight) && (
            <div className="xw-note-line">
              <div className="xw-note-title">关键数据看点</div>
              <p className="xw-note-body">{tabLens?.key_finding || activeBlockLens?.deep_insight}</p>
            </div>
          )}

          {tablePreviewRows.length > 0 && (
            <div className="xw-mini-table-wrap">
              <table className="xw-mini-table">
                <tbody>
                  {tablePreviewRows.map((row, ri) => (
                    <tr key={ri} className={ri === 0 ? 'head' : ''}>
                      {row.map((cell, ci) => (
                        <td key={ci}>{cell.length > 22 ? `${cell.slice(0, 21)}…` : cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {tabLens?.deep_note && (
            <div className="xw-deep-layer">
              <div className="xw-deep-content">
                <p>{tabLens.deep_note}</p>
              </div>
            </div>
          )}

          {cleanTabCaption && (
            <details className="xw-raw-caption-details">
              <summary>查看英文原表注</summary>
              <p>{cleanTabCaption}</p>
            </details>
          )}

          {bestChartTab && (
            <button
              type="button"
              className="xw-ghost-link xw-morph-cta-link"
              onClick={() => onOpenWidgetTab(bestChartTab)}
            >
              <span>用可视化图表读懂这张表</span>
              <AdaptiveIcon name="arrow-right" size={12.5} />
            </button>
          )}
        </div>
      )}

      {/* 3. FIGURE LENS (100% 中文图解，绝不再直接甩英文原图注当解释) */}
      {lensKind === 'figure' && matchedFigure && (
        <div className="xw-morph-body">
          <h3 className="xw-editorial-lead">
            {figLens?.title_zh
              ? `${matchedFigure.label ?? matchedFigure.figure_id} · ${figLens.title_zh}`
              : activeBlockLens?.title_zh
                ? `${matchedFigure.label ?? matchedFigure.figure_id} · ${activeBlockLens.title_zh}`
                : `${matchedFigure.label ?? matchedFigure.figure_id} · 中文看图解读`}
          </h3>

          {(figLens?.beginner_takeaway || activeBlockLens?.beginner_takeaway) ? (
            <p className="xw-editorial-sub">{figLens?.beginner_takeaway ?? activeBlockLens?.beginner_takeaway}</p>
          ) : isLoadingThisBlock ? (
            <p className="xw-editorial-sub">正在为这张图生成中文大白话解读…</p>
          ) : null}

          {paperId && structure?.doc_version && matchedFigure.crop?.crop_id && (
            <div className="xw-morph-fig-preview">
              <img
                src={`/api/papers/${encodeURIComponent(paperId)}/crops/${encodeURIComponent(matchedFigure.crop.crop_id)}.png?v=${encodeURIComponent(structure.doc_version)}&w=480`}
                alt={figLens?.title_zh || matchedFigure.label || matchedFigure.figure_id}
                loading="lazy"
              />
            </div>
          )}

          {(figLens?.what_to_look_for?.length || activeBlockLens?.what_to_look_for?.length) ? (
            <div className="xw-note-line">
              <div className="xw-note-title">3 秒看图抓重点</div>
              <ul className="xw-morph-bullets">
                {(figLens?.what_to_look_for?.length ? figLens.what_to_look_for : activeBlockLens?.what_to_look_for ?? []).map(
                  (pt, idx) => (
                    <li key={idx}>{pt}</li>
                  ),
                )}
              </ul>
            </div>
          ) : figHotspots?.modules?.length ? (
            <div className="xw-note-line">
              <div className="xw-note-title">图中核心模块</div>
              <ul className="xw-morph-bullets">
                {figHotspots.modules.slice(0, 3).map((m) => (
                  <li key={m.id}>
                    <strong>{m.title}：</strong>
                    {m.summary.text}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {(figLens?.deep_note || activeBlockLens?.deep_insight) && (
            <div className="xw-deep-layer">
              <div className="xw-deep-content">
                <p>
                  <strong>深入一层：</strong>
                  {figLens?.deep_note || activeBlockLens?.deep_insight}
                </p>
              </div>
            </div>
          )}

          {cleanFigCaption && (
            <details className="xw-raw-caption-details">
              <summary>查看英文原图注</summary>
              <p>{cleanFigCaption}</p>
            </details>
          )}
        </div>
      )}

      {/* 4. FAILURE / LIMITATION LENS */}
      {lensKind === 'failure' && adaptivePlan?.widgets.failure_anatomy && (
        <div className="xw-morph-body">
          <h3 className="xw-editorial-lead">已切入局限与边界复盘</h3>
          <div className="xw-morph-mini-list">
            {adaptivePlan.widgets.failure_anatomy.items.slice(0, 2).map((it, idx) => (
              <div key={idx} className="xw-note-line signal">
                <div className="xw-note-title">{it.title}</div>
                <p className="xw-note-body">{it.plain}</p>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="xw-ghost-link xw-morph-cta-link"
            onClick={() => onOpenWidgetTab('failure_anatomy')}
          >
            <span>查看完整失败模式清单</span>
            <AdaptiveIcon name="arrow-right" size={12.5} />
          </button>
        </div>
      )}

      {/* 5. NARRATIVE SECTION + ON-DEMAND PARAGRAPH LENS */}
      {lensKind === 'narrative' && (
        <div className="xw-morph-body">
          {/* 若已生成当前单段精解，优先置顶展示；否则展示本节全覆盖中文导读 */}
          {activeBlockLens ? (
            <div className="xw-block-spotlight">
              <div className="xw-kicker-row">
                <span className="xw-kicker">
                  <i className="xw-kicker-dot" />
                  当前段落专属精解 · {activeBlockLens.title_zh}
                </span>
              </div>
              <h3 className="xw-editorial-lead">{activeBlockLens.beginner_takeaway}</h3>
              {activeBlockLens.deep_insight && (
                <div className="xw-note-line">
                  <div className="xw-note-title">深入一层</div>
                  <p className="xw-note-body">{activeBlockLens.deep_insight}</p>
                </div>
              )}
              {activeBlockLens.key_terms && activeBlockLens.key_terms.length > 0 && (
                <div className="xw-term-list">
                  {activeBlockLens.key_terms.map((kt, i) => (
                    <div key={i} className="xw-term-row">
                      <span className="xw-term-k">{kt.term}</span>
                      <span className="xw-term-v">{kt.plain}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              <h3 className="xw-editorial-lead">
                {secLens?.beginner_takeaway ??
                  '这一节正在铺垫核心思路，先抓住作者想解决的痛点与提出的关键招式。'}
              </h3>

              <div className="xw-deep-layer">
                <button
                  type="button"
                  className="xw-deep-toggle"
                  aria-expanded={deepOpen}
                  onClick={() => setDeepOpen((v) => !v)}
                >
                  <span>深入一层 · 本节原理与精读提示</span>
                  <span className="xw-mono-meta">{deepOpen ? '收起' : '展开'}</span>
                </button>
                {deepOpen && (
                  <div className="xw-deep-content">
                    <p>
                      {secLens?.deep_insight ??
                        '可点击下方「精解当前这一段」对左侧正看的这一段单独白话拆解，或直接划词追问。'}
                    </p>
                    {secLens?.key_terms && secLens.key_terms.length > 0 && (
                      <div className="xw-term-list">
                        {secLens.key_terms.map((kt, i) => (
                          <div key={i} className="xw-term-row">
                            <span className="xw-term-k">{kt.term}</span>
                            <span className="xw-term-v">{kt.plain}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {/* 单段实时精解入口 + 自动逐段开关 */}
          {paperId && client.explainAdaptiveBlock && (
            <div className="xw-para-actions">
              {!activeBlockLens && (
                <button
                  type="button"
                  className="xw-ai-btn"
                  disabled={isLoadingThisBlock}
                  onClick={() => triggerExplainBlock(activeBlockId)}
                  data-testid="explain-current-block-btn"
                >
                  <AdaptiveIcon name="spark" size={11.5} />
                  <span>{isLoadingThisBlock ? '正在精解当前段落…' : '精解当前这一段'}</span>
                </button>
              )}
              <label className="xw-auto-toggle" title="开启后，在任意段落停留片刻即自动生成并缓存该段专属中文精解">
                <input
                  type="checkbox"
                  checked={autoBlockMode}
                  onChange={(e) => setAutoBlockMode(e.target.checked)}
                />
                <span>逐段自动精解</span>
              </label>
              {blockError && <span className="xw-mono-meta">{blockError}</span>}
            </div>
          )}
        </div>
      )}

      {/* Minimal Landmark Jumpers */}
      {quickLandmarks.length > 0 && (
        <div className="xw-landmark-row" aria-label="精华节点跳读">
          <span className="xw-landmark-label">跳读</span>
          {quickLandmarks.map((lm) => (
            <button
              key={lm.blockId}
              type="button"
              className={`xw-landmark-btn${activeBlockId === lm.blockId ? ' active' : ''}`}
              onClick={() => onJumpToBlock(lm.blockId, lm.label)}
            >
              <AdaptiveIcon name={lm.icon} size={11.5} />
              <span>{lm.label}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
