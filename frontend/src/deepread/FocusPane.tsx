import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { AdaptiveTabSpec, AdaptiveWidgetId, AdaptiveWorkspacePlan } from '../api/adaptiveTypes'
import type { PaperBlock } from '../api/types'
import type {
  BlueprintContent,
  CardLifecycleState,
  CardsView,
  EgressPlan,
  ModulesContent,
  RelevanceContent,
  SectionUnit,
  Structure,
} from '../api/v02Types'
import { AdaptiveIcon, archetypeIconName, widgetIconName } from '../components/AdaptiveIcon'
import { CardFrame } from '../components/CardFrame'
import { CitationChip } from '../components/CitationChip'
import { Icon } from '../components/Icon'
import { Markdown } from '../guide/Markdown'
import { MathView } from '../guide/Math'
import {
  AblationLabWidget,
  ClinicalCohortWidget,
  EquationLabWidget,
  FailureAnatomyWidget,
  MetricGapWidget,
  SlopeChartWidget,
  TaxonomyDebateWidget,
} from './AdaptiveWidgets'
import {
  findRelatedCardsForBlock,
  formatBlockCitationLabel,
  isBlockValid,
  type ResolvedSymbol,
} from './layout'
import { MethodModuleGraph } from './MethodModuleGraph'
import { SectionMorphLens } from './SectionMorphLens'
import { SymbolChip, SymbolPopover } from './SymbolPopover'

export type FocusTabId = 'context' | AdaptiveWidgetId

export interface FocusPaneProps {
  paperId?: string
  structure: Structure | null
  cardsView: CardsView | null
  adaptivePlan?: AdaptiveWorkspacePlan | null
  adaptiveEnhancing?: boolean
  onEnhanceAdaptive?: () => void
  initialAdaptiveTab?: FocusTabId | null
  egressPlan?: EgressPlan | null
  blocksById: Map<string, PaperBlock>
  activeBlockId: string
  activeSectionId: string
  modulesState: CardLifecycleState
  modulesContent: ModulesContent | undefined
  modulesError?: string | null
  modulesSlow?: boolean
  modulesModelLabel?: string | null
  symbolsState: CardLifecycleState
  symbolsError?: string | null
  symbolsSlow?: boolean
  symbolsModelLabel?: string | null
  allSymbols: ResolvedSymbol[]
  symbolByBlock: Map<string, ResolvedSymbol[]>
  selectedModuleId: string | null
  activeSymbolKey: string | null
  activeSymbolSource?: 'text' | 'module' | 'table' | null
  onSelectModule: (moduleId: string) => void
  onSelectSymbol: (symbolKey: string | null, source?: 'module' | 'table') => void
  onJumpToBlock: (blockId: string, originLabel: string, cellId?: string) => void
  onInvalidAnchor: (msg: string) => void
  onRetryModules: () => void
  onRetrySymbols: () => void
  onCancelModules?: () => void
  onCancelSymbols?: () => void
  onOpenSettings?: () => void
  answerBubble?: ReactNode
  qaThreadCount?: number
  onOpenQaHistory?: () => void
}

/**
 * Peruse 2.2 · 纸墨学刊 × 暗夜墨玉 自适应右栏工作台
 * - 顶部：极简底线式 Tab 栏（1.5px 单色矢量线标 + 隐藏视图逃生口），与左栏工具栏等高齐平
 * - 内容：无嵌套重框，采用发丝分隔线、衬线导读与等宽数据排版
 */
export function FocusPane({
  paperId,
  structure,
  cardsView,
  adaptivePlan = null,
  adaptiveEnhancing = false,
  onEnhanceAdaptive,
  initialAdaptiveTab = null,
  egressPlan,
  blocksById,
  activeBlockId,
  activeSectionId,
  modulesState,
  modulesContent,
  modulesError,
  modulesSlow = false,
  modulesModelLabel = null,
  symbolsState,
  symbolsError,
  symbolsSlow = false,
  symbolsModelLabel = null,
  allSymbols,
  symbolByBlock,
  selectedModuleId,
  activeSymbolKey,
  activeSymbolSource = null,
  onSelectModule,
  onSelectSymbol,
  onJumpToBlock,
  onInvalidAnchor,
  onRetryModules,
  onRetrySymbols,
  onCancelModules,
  onCancelSymbols,
  onOpenSettings,
  answerBubble,
  qaThreadCount = 0,
  onOpenQaHistory,
}: FocusPaneProps) {
  const [activeTab, setActiveTab] = useState<FocusTabId>(initialAdaptiveTab ?? 'context')
  const [pinnedExtraTabs, setPinnedExtraTabs] = useState<AdaptiveWidgetId[]>([])
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [routeExpanded, setRouteExpanded] = useState(false)
  const [digestExpanded, setDigestExpanded] = useState(false)
  const [symbolQuery, setSymbolQuery] = useState('')

  useEffect(() => {
    if (initialAdaptiveTab) {
      setActiveTab(initialAdaptiveTab)
    } else {
      setActiveTab('context')
    }
    setPinnedExtraTabs([])
    setMoreMenuOpen(false)
  }, [paperId, initialAdaptiveTab])

  const sections: SectionUnit[] = useMemo(() => structure?.sections ?? [], [structure])
  const relevanceContent = cardsView?.cards.relevance?.result?.content as RelevanceContent | undefined
  const blueprintCard = cardsView?.cards.blueprint
  const blueprintContent = blueprintCard?.result?.content as BlueprintContent | undefined
  const blueprintLoading = blueprintCard?.state === 'queued' || blueprintCard?.state === 'running'

  const activeSection = useMemo(() => {
    const direct = sections.find((s) => s.section_id === activeSectionId)
    if (direct) return direct
    const blk = blocksById.get(activeBlockId)
    if (blk) {
      for (let i = blk.section_path.length - 1; i >= 0; i -= 1) {
        const hit = sections.find((s) => s.section_id === blk.section_path[i])
        if (hit) return hit
      }
    }
    return sections[0] ?? null
  }, [sections, activeSectionId, activeBlockId, blocksById])

  const activeRelevanceUnit = useMemo(() => {
    if (!relevanceContent || !activeSection) return null
    const exact = relevanceContent.units.find((u) => u.section_id === activeSection.section_id)
    if (exact) return exact
    const blk = blocksById.get(activeBlockId)
    if (blk) {
      for (const sid of blk.section_path) {
        const hit = relevanceContent.units.find((u) => u.section_id === sid)
        if (hit) return hit
      }
    }
    return null
  }, [relevanceContent, activeSection, activeBlockId, blocksById])

  const related = useMemo(
    () => findRelatedCardsForBlock(activeBlockId, cardsView, structure, symbolByBlock),
    [activeBlockId, cardsView, structure, symbolByBlock],
  )

  const hasRelatedCards =
    related.claims.length > 0 || related.blueprintItems.length > 0 || related.symbols.length > 0

  const filteredSymbols = useMemo(() => {
    const q = symbolQuery.trim().toLowerCase()
    if (!q) return allSymbols
    return allSymbols.filter((sym) => {
      const hay = `${sym.latex} ${sym.flat} ${sym.entry?.name ?? ''} ${sym.entry?.meaning.text ?? ''} ${sym.entry?.shape ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [allSymbols, symbolQuery])

  const activeSymbol = useMemo(
    () => (activeSymbolKey ? allSymbols.find((s) => s.key === activeSymbolKey) ?? null : null),
    [activeSymbolKey, allSymbols],
  )

  const isPersonalBasis = relevanceContent?.basis === 'profile'
  const moduleCount = modulesContent?.nodes?.length ?? 0

  const visibleDynamicTabs: AdaptiveTabSpec[] = useMemo(() => {
    if (!adaptivePlan) {
      return [
        { id: 'modules', emoji: '', label: '方法流图', badge: moduleCount > 0 ? String(moduleCount) : null, reason: '' },
        { id: 'symbols', emoji: '', label: '符号表', badge: allSymbols.length > 0 ? String(allSymbols.length) : null, reason: '' },
      ]
    }
    const base = [...adaptivePlan.recommended_tabs]
    const seen = new Set(base.map((t) => t.id))
    for (const extraId of pinnedExtraTabs) {
      if (seen.has(extraId)) continue
      const found = adaptivePlan.hidden_tabs.find((h) => h.id === extraId)
      if (found) {
        base.push(found)
        seen.add(extraId)
      }
    }
    return base
  }, [adaptivePlan, pinnedExtraTabs, moduleCount, allSymbols.length])

  const hiddenMenuTabs = useMemo(() => {
    if (!adaptivePlan) return []
    const visibleIds = new Set(visibleDynamicTabs.map((t) => t.id))
    return adaptivePlan.hidden_tabs.filter((h) => !visibleIds.has(h.id))
  }, [adaptivePlan, visibleDynamicTabs])

  const openWidgetTab = (tabId: AdaptiveWidgetId) => {
    const isVisible = visibleDynamicTabs.some((t) => t.id === tabId)
    if (!isVisible) {
      setPinnedExtraTabs((prev) => (prev.includes(tabId) ? prev : [...prev, tabId]))
    }
    setActiveTab(tabId)
    setMoreMenuOpen(false)
  }

  return (
    <aside className="inspector-pane xw-editorial-pane" aria-label="当前节点精读区" data-testid="focus-pane">
      {/* 顶部极简底线式 Tab 栏（46px，与左栏 .pane-toolbar 严丝合缝） */}
      <div className="pane-toolbar focus-pane-toolbar xw-adaptive-toolbar">
        <div className="xw-editorial-tabs" role="tablist" aria-label="精读自适应视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'context'}
            className="xw-ed-tab"
            onClick={() => setActiveTab('context')}
          >
            <AdaptiveIcon name="compass" size={13.5} />
            <span>随读</span>
          </button>
          {visibleDynamicTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className="xw-ed-tab"
              title={tab.reason || tab.label}
              onClick={() => setActiveTab(tab.id)}
            >
              <AdaptiveIcon name={widgetIconName(tab.id)} size={13.5} />
              <span>{tab.label}</span>
              {tab.badge ? <span className="xw-tab-num">{tab.badge}</span> : null}
            </button>
          ))}
        </div>

        {/* 逃生口：查看或开启 AI 隐藏的低相关视图 */}
        {hiddenMenuTabs.length > 0 && (
          <div className="xw-more-wrap">
            <button
              type="button"
              className="xw-more-trigger"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((v) => !v)}
              title="查看或开启其他隐藏视图"
              data-testid="adaptive-more-views-btn"
            >
              <AdaptiveIcon name="plus" size={12} />
              <span>视图</span>
            </button>
            {moreMenuOpen && (
              <div className="xw-more-popover" role="menu">
                <div className="xw-more-head">
                  <span>已自动隐藏的视图</span>
                  <button type="button" className="xw-ghost-link" onClick={() => setMoreMenuOpen(false)}>
                    关闭
                  </button>
                </div>
                <p className="xw-more-desc">按本篇结构特征自动隐去低相关视图以保持界面克制，可随时点开：</p>
                <div className="xw-more-list">
                  {hiddenMenuTabs.map((h) => (
                    <button
                      key={h.id}
                      type="button"
                      role="menuitem"
                      className="xw-more-item"
                      onClick={() => openWidgetTab(h.id)}
                    >
                      <div className="xw-more-item-top">
                        <span className="xw-more-item-label">
                          <AdaptiveIcon name={widgetIconName(h.id)} size={13} />
                          <strong>{h.label}</strong>
                        </span>
                        <span className="xw-more-open-tag">开启</span>
                      </div>
                      <div className="xw-more-item-reason">{h.reason}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="inspector-scroll xw-editorial-scroll">
        {/* 划词触发后的次级回答气泡 */}
        {answerBubble}

        {/* TAB 1: 随读（极简路由头 + 段落级自动变身镜头 + 原文挂钩证据） */}
        {activeTab === 'context' && (
          <div className="xw-editorial-stack">
            {/* 论文级 AI 视图路由条（无嵌套重框，发丝线收尾） */}
            {adaptivePlan && (
              <section className="xw-route-block" data-testid="adaptive-route-strip">
                <div className="xw-route-top">
                  <button
                    type="button"
                    className="xw-route-summary-btn"
                    aria-expanded={routeExpanded}
                    onClick={() => setRouteExpanded((v) => !v)}
                  >
                    <AdaptiveIcon name={archetypeIconName(adaptivePlan.archetype.id)} size={13.5} />
                    <span className="xw-route-badge">{adaptivePlan.archetype.label}</span>
                    <span className="xw-mono-meta">
                      {adaptivePlan.archetype.fingerprint.equations} 式 · {adaptivePlan.archetype.fingerprint.tables} 表 ·{' '}
                      {adaptivePlan.archetype.fingerprint.figures} 图
                    </span>
                    <Icon name={routeExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
                  </button>

                  {onEnhanceAdaptive && (
                    <button
                      type="button"
                      className={`xw-ai-btn${adaptivePlan.source === 'ai' ? ' ready' : ''}`}
                      disabled={adaptiveEnhancing}
                      onClick={onEnhanceAdaptive}
                      title={
                        adaptivePlan.source === 'ai'
                          ? `已由 ${adaptivePlan.model_label ?? 'AI'} 定制，点击重新生成`
                          : '调用当前 AI 模型深度定制白话类比与可视化'
                      }
                      data-testid="adaptive-enhance-btn"
                    >
                      <AdaptiveIcon name="spark" size={11.5} />
                      <span>
                        {adaptiveEnhancing
                          ? '定制中…'
                          : adaptivePlan.source === 'ai'
                            ? 'AI 已定制'
                            : 'AI 定制'}
                      </span>
                    </button>
                  )}
                </div>

                <p className="xw-route-analogy">{adaptivePlan.archetype.beginner_analogy}</p>

                {routeExpanded && (
                  <div className="xw-route-details">
                    <p className="xw-route-rationale">{adaptivePlan.archetype.rationale}</p>
                    <div className="xw-pill-row">
                      {adaptivePlan.recommended_tabs.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          className="xw-pill-btn"
                          onClick={() => openWidgetTab(t.id)}
                        >
                          {t.label} →
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* 单行可展开的全文主旨 */}
            {(blueprintContent?.tldr?.text || blueprintLoading) && (
              <section className="xw-digest-line" aria-label="本文核心导读" data-testid="deepread-digest">
                <button
                  type="button"
                  className="xw-digest-toggle"
                  onClick={() => setDigestExpanded((v) => !v)}
                  aria-expanded={digestExpanded}
                >
                  <span className="xw-kicker">主旨</span>
                  <span className="xw-digest-oneliner">
                    {blueprintContent?.tldr?.text ?? '正在生成本文一句话主旨…'}
                  </span>
                  <Icon name={digestExpanded ? 'chevron-down' : 'chevron-right'} size={13} />
                </button>
                {digestExpanded && blueprintContent && (
                  <div className="xw-digest-body">
                    {blueprintContent.tldr?.text && <p className="xw-digest-tldr">{blueprintContent.tldr.text}</p>}
                    <div className="xw-digest-stages">
                      {(
                        [
                          ['problem', '问题'],
                          ['method', '方法'],
                          ['result', '结果'],
                          ['limitation', '局限'],
                        ] as const
                      ).map(([key, label]) => {
                        const stage = blueprintContent[key]
                        if (!stage?.sentence?.text) return null
                        const anchor = stage.sentence.anchors?.[0]
                        const valid = isBlockValid(anchor, blocksById)
                        return (
                          <div key={key} className="xw-digest-stage">
                            <div className="xw-digest-stage-head">
                              <span className="xw-kicker">{label}</span>
                              {valid && anchor && (
                                <button
                                  type="button"
                                  className="xw-ghost-link"
                                  onClick={() => onJumpToBlock(anchor, `核心脉络 · ${label}`)}
                                >
                                  看原文
                                </button>
                              )}
                            </div>
                            <p>{stage.sentence.text}</p>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </section>
            )}

            <hr className="xw-hairline" />

            {/* 段落级自动变身镜头 */}
            <SectionMorphLens
              paperId={paperId}
              structure={structure}
              cardsView={cardsView}
              adaptivePlan={adaptivePlan}
              blocksById={blocksById}
              activeBlockId={activeBlockId}
              activeSection={activeSection}
              relatedSymbols={related.symbols}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
              onOpenWidgetTab={openWidgetTab}
            />

            <hr className="xw-hairline" />

            {/* 原文关联证据与宣称 */}
            <section className="focus-related-section" aria-label="当前段落相关卡片" data-testid="related-cards-panel">
              <div className="xw-kicker-row">
                <span className="xw-kicker">
                  <i className="xw-kicker-dot" />
                  {hasRelatedCards ? 'GROUNDED EVIDENCE · 关联原文证据' : 'READING NOTE · 本节定位'}
                </span>
                {activeRelevanceUnit?.level && activeRelevanceUnit.level !== 'unrated' && (
                  <span className={`focus-level-pill level-${activeRelevanceUnit.level}`}>
                    {activeRelevanceUnit.level === 'must'
                      ? '必读'
                      : activeRelevanceUnit.level === 'skim'
                        ? '略读'
                        : '可跳'}
                  </span>
                )}
              </div>

              {!hasRelatedCards && (
                <div
                  className={isPersonalBasis ? 'block-persona' : 'xw-note-line'}
                  data-testid="section-fallback-card"
                >
                  <div className="xw-note-title">
                    {isPersonalBasis ? `个人视角 · ${relevanceContent?.profile_name ?? '研究画像'}` : '阅读提示'}
                  </div>
                  <p className="xw-note-body">
                    {activeRelevanceUnit?.reason?.text ??
                      '划选左侧任意英文句子或术语，即可就地触发白话解释、翻译或结合你的研究方向追问。'}
                  </p>
                </div>
              )}

              {hasRelatedCards && (
                <div className="related-cards-list">
                  {related.claims.map((entry) => {
                    const isUnverified = entry.claim.verification === 'unverified'
                    const isCaution = !isUnverified && entry.claim.emphasis === 'caution'
                    const isInnovation = !isUnverified && entry.claim.emphasis === 'innovation'
                    const firstCell = entry.comparisons.find((c) => c.resolved?.kind === 'cell')?.resolved
                    const tableBlock = firstCell?.table_id
                      ? structure?.tables.find((t) => t.table_id === firstCell.table_id)?.block_id
                      : undefined
                    const targetBlock = tableBlock ?? entry.claim.anchors[0] ?? ''
                    const anchorValid = isBlockValid(targetBlock, blocksById)

                    return (
                      <article
                        key={`rel-claim-${entry.id}`}
                        className={isUnverified ? 'block-unverified' : 'xw-evidence-item'}
                        data-testid={`related-claim-${entry.id}`}
                      >
                        <div className="related-card-head">
                          <span className="xw-kicker">核心结论</span>
                          {(isCaution || isInnovation) && (
                            <span className={`xw-mono-tag${isCaution ? ' signal' : ''}`}>
                              {isInnovation ? '关键创新' : '需留意'}
                            </span>
                          )}
                        </div>
                        <div className="xw-evidence-text">
                          <Markdown text={entry.claim.text} inline />
                        </div>
                        {entry.comparisons.length > 0 && (
                          <div className="related-evidence-chips">
                            {entry.comparisons.slice(0, 4).map((cmp, idx) => {
                              if (!cmp.resolved) return null
                              const cellId = cmp.resolved.kind === 'cell' ? cmp.resolved.cell_id : undefined
                              const blkId =
                                cmp.resolved.kind === 'cell' && cmp.resolved.table_id
                                  ? structure?.tables.find((t) => t.table_id === cmp.resolved!.table_id)?.block_id
                                  : cmp.resolved.kind === 'text'
                                    ? cmp.resolved.block_id
                                    : targetBlock
                              const valid = isBlockValid(blkId, blocksById)
                              return (
                                <CitationChip
                                  key={`${entry.id}-cmp-${idx}`}
                                  label={`${cmp.label}: ${cmp.resolved.display}`}
                                  verification={valid ? (isUnverified ? 'anchored' : 'verified') : 'unverified'}
                                  onClick={() => {
                                    if (valid && blkId) onJumpToBlock(blkId, `相关宣称 · ${cmp.label}`, cellId)
                                  }}
                                  onUnverifiedClick={() => onInvalidAnchor('该证据出处已失效或待核对，无法跳转')}
                                />
                              )
                            })}
                          </div>
                        )}
                        {entry.comparisons.length === 0 && (
                          <div style={{ marginTop: 8 }}>
                            <CitationChip
                              label={
                                anchorValid
                                  ? formatBlockCitationLabel(targetBlock, blocksById, structure, '出处')
                                  : '出处已失效'
                              }
                              verification={anchorValid ? entry.claim.verification : 'unverified'}
                              onClick={() => {
                                if (anchorValid) onJumpToBlock(targetBlock, '相关宣称')
                              }}
                              onUnverifiedClick={() => onInvalidAnchor('该宣称出处尚未核对，无法跳转')}
                            />
                          </div>
                        )}
                      </article>
                    )
                  })}

                  {related.blueprintItems.map((bp, idx) => {
                    const isUnverified = bp.item.verification === 'unverified'
                    const targetBlock = bp.tableBlockId ?? bp.item.anchors[0] ?? ''
                    const anchorValid = isBlockValid(targetBlock, blocksById)
                    return (
                      <article
                        key={`rel-bp-${bp.stageKey}-${idx}`}
                        className={isUnverified ? 'block-unverified' : 'xw-evidence-item'}
                        data-testid={`related-blueprint-${bp.stageKey}`}
                      >
                        <div className="related-card-head">
                          <span className="xw-kicker">{bp.stageLabel}</span>
                          {!isUnverified && bp.item.emphasis === 'innovation' && (
                            <span className="xw-mono-tag">关键创新</span>
                          )}
                        </div>
                        <div className="xw-evidence-text">
                          <Markdown text={bp.item.text} inline />
                        </div>
                        {bp.keyMetricDisplay && (
                          <div className="xw-mono-val" style={{ marginTop: 4, fontSize: 13 }}>
                            {bp.keyMetricLabel} · {bp.keyMetricDisplay}
                          </div>
                        )}
                        <div style={{ marginTop: 8 }}>
                          <CitationChip
                            label={
                              anchorValid
                                ? formatBlockCitationLabel(targetBlock, blocksById, structure, '出处')
                                : '出处已失效'
                            }
                            verification={anchorValid ? bp.item.verification : 'unverified'}
                            onClick={() => {
                              if (anchorValid) onJumpToBlock(targetBlock, bp.stageLabel, bp.cellId)
                            }}
                            onUnverifiedClick={() => onInvalidAnchor('该骨架出处尚未核对，无法跳转')}
                          />
                        </div>
                      </article>
                    )
                  })}

                  {related.symbols.length > 0 && (
                    <div className="xw-evidence-item" data-testid="related-symbols">
                      <div className="xw-kicker">本段涉及符号</div>
                      <div className="symbol-row" style={{ marginTop: 8 }}>
                        {related.symbols.map((sym) => (
                          <SymbolChip
                            key={sym.key}
                            symbol={sym}
                            active={activeSymbolKey === sym.key && activeSymbolSource === 'table'}
                            onClick={() =>
                              onSelectSymbol(
                                activeSymbolKey === sym.key && activeSymbolSource === 'table' ? null : sym.key,
                                'table',
                              )
                            }
                          />
                        ))}
                      </div>
                      {activeSymbol &&
                        activeSymbolSource === 'table' &&
                        related.symbols.some((s) => s.key === activeSymbol.key) && (
                          <div style={{ marginTop: 10 }}>
                            <SymbolPopover
                              symbol={activeSymbol}
                              blocksById={blocksById}
                              structure={structure}
                              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
                              onInvalidAnchor={onInvalidAnchor}
                              onClose={() => onSelectSymbol(null)}
                            />
                          </div>
                        )}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        {/* DYNAMIC ADAPTIVE WIDGET TABS */}
        {activeTab === 'equation_lab' &&
          (adaptivePlan?.widgets.equation_lab ? (
            <EquationLabWidget
              data={adaptivePlan.widgets.equation_lab}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">本篇正文暂未检测到需要解剖的数学公式。</div>
          ))}

        {activeTab === 'metric_gap' &&
          (adaptivePlan?.widgets.metric_gap ? (
            <MetricGapWidget
              data={adaptivePlan.widgets.metric_gap}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">本篇暂未检测到适合哑铃图展示的双指标对比表。</div>
          ))}

        {activeTab === 'slope_chart' &&
          (adaptivePlan?.widgets.slope_chart ? (
            <SlopeChartWidget
              data={adaptivePlan.widgets.slope_chart}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">本篇暂未检测到多难度/多阶段退化对比表。</div>
          ))}

        {activeTab === 'ablation_lab' &&
          (adaptivePlan?.widgets.ablation_lab ? (
            <AblationLabWidget
              data={adaptivePlan.widgets.ablation_lab}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">本篇暂未检测到多变体消融实验表。</div>
          ))}

        {activeTab === 'failure_anatomy' &&
          (adaptivePlan?.widgets.failure_anatomy ? (
            <FailureAnatomyWidget
              data={adaptivePlan.widgets.failure_anatomy}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">本篇暂未提取到明确的失败模式或局限条目。</div>
          ))}

        {activeTab === 'clinical_cohort' &&
          (adaptivePlan?.widgets.clinical_cohort ? (
            <ClinicalCohortWidget
              data={adaptivePlan.widgets.clinical_cohort}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">本篇非医学队列/语料构建类论文。</div>
          ))}

        {activeTab === 'taxonomy_debate' &&
          (adaptivePlan?.widgets.taxonomy_debate ? (
            <TaxonomyDebateWidget
              data={adaptivePlan.widgets.taxonomy_debate}
              blocksById={blocksById}
              onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            />
          ) : (
            <div className="xw-empty-card">暂未生成方法脉络与辩证视图。</div>
          ))}

        {activeTab === 'modules' && (
          <MethodModuleGraph
            state={modulesState}
            modulesContent={modulesContent}
            structure={structure}
            blocksById={blocksById}
            symbolByBlock={symbolByBlock}
            allSymbols={allSymbols}
            selectedModuleId={selectedModuleId}
            activeSymbolKey={activeSymbolSource === 'module' ? activeSymbolKey : null}
            errorMessage={modulesError}
            hasPreviousResult={Boolean(cardsView?.cards.modules?.result)}
            slow={modulesSlow}
            modelLabel={modulesModelLabel}
            egressPlan={egressPlan}
            onSelectModule={onSelectModule}
            onSelectSymbol={(key) => onSelectSymbol(key, 'module')}
            onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
            onInvalidAnchor={onInvalidAnchor}
            onRetry={onRetryModules}
            onCancel={onCancelModules}
            onOpenSettings={onOpenSettings}
          />
        )}

        {activeTab === 'symbols' && (
          <section className="focus-symbols-section" aria-label="符号速查表" data-testid="symbol-table-section">
            <CardFrame
              title="公式与正文符号"
              state={
                allSymbols.length > 0 && (symbolsState === 'missing' || symbolsState === 'unavailable')
                  ? 'ready'
                  : symbolsState
              }
              errorMessage={symbolsError}
              hasPreviousResult={allSymbols.length > 0}
              slow={symbolsSlow}
              modelLabel={symbolsModelLabel}
              showChildrenWhileRunning={allSymbols.length > 0}
              egressPlan={egressPlan}
              onRetry={onRetrySymbols}
              onCancel={onCancelSymbols}
              onOpenSettings={onOpenSettings}
              skeleton={
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-busy="true">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="skeleton-line" style={{ width: '90%', height: 26 }} />
                  ))}
                </div>
              }
            >
              {allSymbols.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {allSymbols.length > 5 && (
                    <input
                      type="search"
                      className="qa-input"
                      aria-label="筛选数学符号"
                      placeholder="按符号名或含义筛选…"
                      value={symbolQuery}
                      onChange={(e) => setSymbolQuery(e.target.value)}
                    />
                  )}

                  <div className="symbol-glossary" data-testid="symbol-glossary-list">
                    {filteredSymbols.map((sym) => {
                      const targetId = sym.entry?.defined_in ?? sym.occurrenceBlockIds[0] ?? ''
                      const valid = isBlockValid(targetId, blocksById)
                      const isExpanded = activeSymbolKey === sym.key && activeSymbolSource === 'table'
                      const cleanTex = sym.latex.replace(/^\$+|\$+$/g, '')
                      return (
                        <div key={`gloss-${sym.key}`} className={`symbol-glossary-item${isExpanded ? ' active' : ''}`}>
                          <div
                            className="symbol-glossary-row"
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelectSymbol(isExpanded ? null : sym.key, 'table')}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                onSelectSymbol(isExpanded ? null : sym.key, 'table')
                              }
                            }}
                          >
                            <span className="symbol-glossary-sym">
                              <MathView tex={cleanTex} display={false} />
                            </span>
                            <div className="symbol-glossary-meaning">
                              {sym.entry ? (
                                <>
                                  {sym.entry.name && <strong className="symbol-glossary-name">{sym.entry.name}：</strong>}
                                  <span>{sym.entry.meaning.text}</span>
                                </>
                              ) : (
                                <span style={{ color: 'var(--fg-muted)' }}>
                                  候选符号（{sym.equationLabels[0] ?? '原文公式出现'}）
                                </span>
                              )}
                              {valid && targetId && (
                                <button
                                  type="button"
                                  className="cite-link symbol-glossary-jump"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    onJumpToBlock(targetId, `符号定义 · ${sym.flat || sym.latex}`)
                                  }}
                                >
                                  看定义
                                </button>
                              )}
                            </div>
                          </div>
                          {isExpanded && (
                            <div style={{ marginTop: 8 }}>
                              <SymbolPopover
                                symbol={sym}
                                blocksById={blocksById}
                                structure={structure}
                                onJumpToBlock={(bid, label) => onJumpToBlock(bid, label)}
                                onInvalidAnchor={onInvalidAnchor}
                                onClose={() => onSelectSymbol(null)}
                              />
                            </div>
                          )}
                        </div>
                      )
                    })}
                    {filteredSymbols.length === 0 && (
                      <div style={{ fontSize: 13.5, color: 'var(--fg-muted)', padding: '6px 2px' }}>
                        没有匹配的符号。
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: 13.5, color: 'var(--fg-muted)' }}>
                  本篇暂未提取到需要单独解释的数学符号。
                </div>
              )}
            </CardFrame>
          </section>
        )}
      </div>

      {/* 焦点栏底部：极简问答记录入口 */}
      {onOpenQaHistory && (
        <div className="focus-qa-footer">
          <button
            type="button"
            className="btn-ghost focus-qa-history-btn"
            onClick={onOpenQaHistory}
            data-testid="open-qa-history-btn"
          >
            <span>问答记录{qaThreadCount > 0 ? ` · ${qaThreadCount}` : ''}</span>
            <span className="focus-qa-footer-hint">⌘K</span>
          </button>
        </div>
      )}
    </aside>
  )
}
