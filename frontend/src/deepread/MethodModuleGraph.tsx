import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { PaperBlock } from '../api/types'
import type {
  CardLifecycleState,
  EgressPlan,
  Equation,
  ModulesContent,
  Structure,
} from '../api/v02Types'
import { CardFrame } from '../components/CardFrame'
import { CitationChip } from '../components/CitationChip'
import { Markdown } from '../guide/Markdown'
import { MathView } from '../guide/Math'
import {
  formatBlockCitationLabel,
  isBlockValid,
  layoutModuleGraph,
  type ResolvedSymbol,
} from './layout'
import { SymbolChip, SymbolPopover } from './SymbolPopover'

export interface MethodModuleGraphProps {
  state: CardLifecycleState
  modulesContent: ModulesContent | undefined
  structure: Structure | null
  blocksById: Map<string, PaperBlock>
  symbolByBlock: Map<string, ResolvedSymbol[]>
  allSymbols: ResolvedSymbol[]
  selectedModuleId: string | null
  activeSymbolKey: string | null
  errorMessage?: string | null
  hasPreviousResult?: boolean
  slow?: boolean
  modelLabel?: string | null
  egressPlan?: EgressPlan | null
  hideHeader?: boolean
  onSelectModule: (moduleId: string) => void
  onSelectSymbol: (symbolKey: string | null) => void
  onJumpToBlock: (blockId: string, originLabel: string) => void
  onInvalidAnchor: (msg: string) => void
  onRetry: () => void
  onCancel?: () => void
  onSwitchModelRetry?: () => void
  onOpenSettings?: () => void
}

/**
 * 方法模块图（规格 §3.3 & §4.6 & api-v02 §7.3）：
 * - 2–8 节点，前端自排从左到右分层布局（不引入布局库）
 * - SVG 有向边连接分层节点，清晰表达数据流向
 * - 方向键移动焦点并切换当前节点（roving tabindex + ref.focus）
 * - 创新节点（emphasis === 'innovation' 且非 unverified）橙色描边，不自行加橙
 * - 点击节点看输入、输出、机制、公式（KaTeX 或公式裁图）、符号速查与出处
 */
export function MethodModuleGraph({
  state,
  modulesContent,
  structure,
  blocksById,
  symbolByBlock,
  allSymbols,
  selectedModuleId,
  activeSymbolKey,
  errorMessage,
  hasPreviousResult = false,
  slow = false,
  modelLabel = null,
  egressPlan,
  hideHeader = false,
  onSelectModule,
  onSelectSymbol,
  onJumpToBlock,
  onInvalidAnchor,
  onRetry,
  onCancel,
  onSwitchModelRetry,
  onOpenSettings,
}: MethodModuleGraphProps) {
  const layout = useMemo(() => layoutModuleGraph(modulesContent), [modulesContent])
  const nodeRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [graphView, setGraphView] = useState<'stepper' | 'dag'>('stepper')

  const eqById = useMemo(() => {
    const map = new Map<string, Equation>()
    for (const eq of structure?.equations ?? []) {
      map.set(eq.equation_id, eq)
    }
    return map
  }, [structure])

  // 默认优先选中首个「关键创新」节点，否则选中步骤 1（绝不默认选中滚出视野外的最后一步）
  const defaultNode = useMemo(() => {
    return (
      layout.orderedNodes.find(
        (item) =>
          item.node.mechanism.verification !== 'unverified' &&
          item.node.mechanism.emphasis === 'innovation',
      ) ??
      layout.orderedNodes[0] ??
      null
    )
  }, [layout.orderedNodes])

  const activeLayered =
    (selectedModuleId ? layout.nodesById.get(selectedModuleId) : undefined) ??
    defaultNode
  const activeNode = activeLayered?.node ?? null

  useEffect(() => {
    if (graphView !== 'dag' || !activeLayered) return
    const btn = nodeRefs.current[activeLayered.index]
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    }
  }, [graphView, activeLayered])

  const activeEquations = useMemo(() => {
    if (!activeNode) return []
    return activeNode.equation_ids
      .map((id) => ({ id, eq: eqById.get(id) ?? null, block: blocksById.get(id) ?? null }))
      .filter((item) => item.eq !== null || item.block !== null)
  }, [activeNode, eqById, blocksById])

  const activeNodeSymbols = useMemo(() => {
    if (!activeNode) return []
    const seen = new Set<string>()
    const out: ResolvedSymbol[] = []
    const addBlock = (bid: string) => {
      for (const s of symbolByBlock.get(bid) ?? []) {
        if (!seen.has(s.key)) {
          seen.add(s.key)
          out.push(s)
        }
      }
    }
    for (const eid of activeNode.equation_ids) addBlock(eid)
    for (const aid of activeNode.mechanism.anchors) addBlock(aid)
    return out
  }, [activeNode, symbolByBlock])

  const activeSymbol = useMemo(
    () => (activeSymbolKey ? allSymbols.find((s) => s.key === activeSymbolKey) ?? null : null),
    [activeSymbolKey, allSymbols],
  )

  const handleKeyDown = (orderedIdx: number, e: React.KeyboardEvent) => {
    const count = layout.orderedNodes.length
    if (count === 0) return
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (orderedIdx + 1) % count
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (orderedIdx - 1 + count) % count
    }
    if (nextIdx !== null) {
      e.preventDefault()
      const target = layout.orderedNodes[nextIdx]
      onSelectModule(target.node.id)
      onSelectSymbol(null)
      nodeRefs.current[nextIdx]?.focus()
    }
  }

  // 计算分层 DAG 几何坐标用于 SVG 边渲染（纯计算，无外部库）
  const COL_W = 164
  const COL_GAP = 32
  const ROW_H = 88
  const ROW_GAP = 12
  const PAD = 6

  const maxRows = Math.max(1, ...layout.layers.map((l) => l.length))
  const svgW = Math.max(
    COL_W + PAD * 2,
    layout.layers.length * COL_W + Math.max(0, layout.layers.length - 1) * COL_GAP + PAD * 2,
  )
  const svgH = Math.max(ROW_H + PAD * 2, maxRows * ROW_H + Math.max(0, maxRows - 1) * ROW_GAP + PAD * 2)

  const nodePos = (layer: number, row: number, colLen: number) => {
    const colHeight = colLen * ROW_H + Math.max(0, colLen - 1) * ROW_GAP
    const yOffset = (svgH - PAD * 2 - colHeight) / 2
    const x = PAD + layer * (COL_W + COL_GAP)
    const y = PAD + yOffset + row * (ROW_H + ROW_GAP)
    return { x, y, cx: x + COL_W / 2, cy: y + ROW_H / 2 }
  }

  const hasNodes = layout.orderedNodes.length > 0

  return (
    <CardFrame
      title="方法模块图"
      state={state}
      errorMessage={errorMessage}
      hasPreviousResult={hasPreviousResult}
      slow={slow}
      modelLabel={modelLabel}
      hideHeader={hideHeader}
      showChildrenWhileRunning={hasNodes}
      egressPlan={egressPlan}
      onRetry={onRetry}
      onCancel={onCancel}
      onSwitchModelRetry={onSwitchModelRetry}
      onOpenSettings={onOpenSettings}
      skeleton={
        <div className="module-dag-skeleton" data-testid="modules-skeleton" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="module-node" style={{ minHeight: 62 }}>
              <div className="skeleton-line" style={{ width: '48%' }} />
              <div className="skeleton-line" style={{ width: '85%', marginTop: 6 }} />
            </div>
          ))}
        </div>
      }
    >
      {hasNodes ? (
        <div className="module-graph-wrap" data-testid="method-module-graph">
          <div className="module-view-bar">
            <span className="module-view-summary">
              共 {layout.orderedNodes.length} 个核心步骤 · 点击查看输入输出与机制
            </span>
            <div className="segmented" role="tablist" aria-label="方法图布局切换">
              <button
                type="button"
                role="tab"
                aria-selected={graphView === 'stepper'}
                className="segmented-item module-view-tab"
                onClick={() => setGraphView('stepper')}
              >
                步进流
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={graphView === 'dag'}
                className="segmented-item module-view-tab"
                onClick={() => setGraphView('dag')}
              >
                拓扑图
              </button>
            </div>
          </div>

          {graphView === 'stepper' ? (
            <div className="module-stepper" role="group" aria-label="方法模块步骤">
              {layout.orderedNodes.map((item) => {
                const { node, index, layer } = item
                const isActive = activeNode?.id === node.id
                const isUnverified = node.mechanism.verification === 'unverified'
                const isInnovation = !isUnverified && node.mechanism.emphasis === 'innovation'
                return (
                  <button
                    key={node.id}
                    ref={(el) => {
                      nodeRefs.current[index] = el
                    }}
                    type="button"
                    tabIndex={isActive ? 0 : -1}
                    aria-pressed={isActive}
                    data-module-id={node.id}
                    data-layer={layer}
                    className={`module-step-row${isActive ? ' active' : ''}${isInnovation ? ' innovation' : ''}${isUnverified ? ' unverified' : ''}`}
                    onClick={() => {
                      onSelectModule(node.id)
                      onSelectSymbol(null)
                    }}
                    onKeyDown={(e) => handleKeyDown(index, e)}
                  >
                    <span className="module-step-badge">{layer + 1}</span>
                    <span className="module-step-body">
                      <span className="module-step-title">{node.title}</span>
                      {node.repeat && <span className="module-repeat-badge">{node.repeat}</span>}
                    </span>
                    {isInnovation && <span className="module-innov-dot" title="关键创新">创新</span>}
                  </button>
                )
              })}
            </div>
          ) : (
            /* 从左到右分层有向图 */
            <div className="module-dag-scroll">
              <div
                className="module-dag-canvas"
                style={{ width: svgW, height: svgH }}
                role="group"
                aria-label="方法模块节点"
              >
                {/* SVG 有向边层 */}
                <svg
                  className="module-dag-edges"
                  width={svgW}
                  height={svgH}
                  viewBox={`0 0 ${svgW} ${svgH}`}
                  aria-hidden="true"
                  data-testid="module-dag-edges"
                >
                  <defs>
                    <marker
                      id="xw-dag-arrow"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--border-strong)" />
                    </marker>
                  </defs>
                  {layout.edges.map((edge, idx) => {
                    const fromNode = layout.nodesById.get(edge.from)
                    const toNode = layout.nodesById.get(edge.to)
                    if (!fromNode || !toNode) return null
                    const p1 = nodePos(fromNode.layer, fromNode.row, layout.layers[fromNode.layer].length)
                    const p2 = nodePos(toNode.layer, toNode.row, layout.layers[toNode.layer].length)
                    const startX = p1.x + COL_W
                    const startY = p1.cy
                    const endX = p2.x - 2
                    const endY = p2.cy
                    const midX = (startX + endX) / 2
                    const isActiveEdge = activeNode && (edge.from === activeNode.id || edge.to === activeNode.id)
                    const d =
                      toNode.layer > fromNode.layer
                        ? `M ${startX} ${startY} C ${midX} ${startY}, ${midX} ${endY}, ${endX} ${endY}`
                        : `M ${p1.cx} ${p1.y + ROW_H} Q ${p1.cx} ${Math.max(p1.y, p2.y) + ROW_H + 16}, ${p2.cx} ${p2.y + ROW_H}`
                    return (
                      <g key={`${edge.from}->${edge.to}-${idx}`} data-edge={`${edge.from}->${edge.to}`}>
                        <path
                          d={d}
                          fill="none"
                          stroke={isActiveEdge ? 'var(--brand-primary)' : 'var(--border-strong)'}
                          strokeWidth={isActiveEdge ? 2 : 1.5}
                          markerEnd="url(#xw-dag-arrow)"
                        />
                      </g>
                    )
                  })}
                </svg>

                {/* 分层节点按钮（roving tabindex + 方向键焦点移动） */}
                {layout.orderedNodes.map((item) => {
                  const { node, index, layer, row } = item
                  const pos = nodePos(layer, row, layout.layers[layer].length)
                  const isActive = activeNode?.id === node.id
                  const isUnverified = node.mechanism.verification === 'unverified'
                  const isInnovation = !isUnverified && node.mechanism.emphasis === 'innovation'
                  return (
                    <button
                      key={node.id}
                      ref={(el) => {
                        nodeRefs.current[index] = el
                      }}
                      type="button"
                      tabIndex={isActive ? 0 : -1}
                      aria-pressed={isActive}
                      data-module-id={node.id}
                      data-layer={layer}
                      className={`module-node module-dag-node${isActive ? ' active' : ''}${isInnovation ? ' innovation' : ''}${isUnverified ? ' unverified' : ''}`}
                      style={{
                        left: pos.x,
                        top: pos.y,
                        width: COL_W,
                        height: ROW_H,
                      }}
                      onClick={() => {
                        onSelectModule(node.id)
                        onSelectSymbol(null)
                      }}
                      onKeyDown={(e) => handleKeyDown(index, e)}
                    >
                      <span className="module-step">
                        {node.repeat ? `${node.repeat}` : `步骤 ${layer + 1}`}
                      </span>
                      <span className="module-name">{node.title}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* 选中模块详情 */}
          {activeNode && (
            <div className="module-detail" data-testid="module-detail">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong>
                    {activeNode.title}
                    {activeNode.title_en ? ` (${activeNode.title_en})` : ''}
                  </strong>
                  {activeNode.repeat && <span className="module-repeat-badge">{activeNode.repeat}</span>}
                  {activeNode.mechanism.verification !== 'unverified' &&
                    activeNode.mechanism.emphasis === 'innovation' && (
                      <span className="encoding-label caution" style={{ margin: 0 }}>
                        关键创新
                      </span>
                    )}
                </div>
                {(() => {
                  const firstAnchor = activeNode.mechanism.anchors[0] ?? null
                  const valid = isBlockValid(firstAnchor, blocksById)
                  const ver = valid ? activeNode.mechanism.verification : 'unverified'
                  const label = valid
                    ? formatBlockCitationLabel(firstAnchor, blocksById, structure, '定位原文')
                    : '出处待核对'
                  return (
                    <CitationChip
                      label={label}
                      verification={ver}
                      onClick={() => {
                        if (valid && firstAnchor) onJumpToBlock(firstAnchor, `方法模块 · ${activeNode.title}`)
                      }}
                      onUnverifiedClick={() =>
                        onInvalidAnchor(
                          valid
                            ? `模块「${activeNode.title}」的出处尚未核对（待核对）`
                            : `模块「${activeNode.title}」的出处锚点已失效，无法跳转`,
                        )
                      }
                    />
                  )
                })()}
              </div>

              {(activeNode.inputs || activeNode.outputs) && (
                <div className="io-grid">
                  {activeNode.inputs && (
                    <div className="io-row">
                      <span className="io-key">输入</span>
                      <span>{activeNode.inputs}</span>
                    </div>
                  )}
                  {activeNode.outputs && (
                    <div className="io-row">
                      <span className="io-key">输出</span>
                      <span>{activeNode.outputs}</span>
                    </div>
                  )}
                </div>
              )}

              <div
                className={
                  activeNode.mechanism.verification === 'unverified' ? 'block-unverified' : 'block-fact'
                }
              >
                <div style={{ fontSize: 14 }}>
                  <Markdown text={activeNode.mechanism.text} inline />
                </div>
                {activeNode.mechanism.emphasis_reason &&
                  activeNode.mechanism.verification !== 'unverified' &&
                  activeNode.mechanism.emphasis !== 'none' && (
                    <div style={{ fontSize: 14, color: 'var(--warn-text)', marginTop: 6 }}>
                      {activeNode.mechanism.emphasis === 'innovation' ? '创新点：' : '需注意：'}
                      {activeNode.mechanism.emphasis_reason}
                    </div>
                  )}
              </div>

              {/* 关联公式（已解码用 KaTeX，未解码用公式裁图） */}
              {activeEquations.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {activeEquations.map(({ id, eq, block }) => {
                    const isDecoded = Boolean(eq?.decoded && eq.latex)
                    return (
                      <div key={id} className="formula-box">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <div style={{ flex: 1, minWidth: 0, overflowX: 'auto' }}>
                            {isDecoded && eq?.latex ? (
                              <MathView tex={eq.latex} display />
                            ) : eq?.crop ? (
                              <div className="paper-figure-box" style={{ padding: 6 }}>
                                <img
                                  src={eq.crop.url}
                                  alt={`公式 ${eq.number ?? id}`}
                                  loading="lazy"
                                  decoding="async"
                                />
                              </div>
                            ) : (
                              <span>{eq?.latex ?? block?.markdown_latex ?? id}</span>
                            )}
                          </div>
                          {eq?.number && (
                            <span style={{ color: 'var(--fg-muted)', fontSize: 14, flexShrink: 0 }}>
                              {eq.number}
                            </span>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* 关联符号速查 */}
              {activeNodeSymbols.length > 0 && (
                <div className="symbol-row">
                  <span style={{ fontSize: 14, color: 'var(--fg-muted)' }}>本模块符号：</span>
                  {activeNodeSymbols.slice(0, 12).map((sym) => (
                    <SymbolChip
                      key={sym.key}
                      symbol={sym}
                      active={activeSymbolKey === sym.key}
                      onClick={() => onSelectSymbol(activeSymbolKey === sym.key ? null : sym.key)}
                    />
                  ))}
                </div>
              )}

              {activeSymbol && activeNodeSymbols.some((s) => s.key === activeSymbol.key) && (
                <SymbolPopover
                  symbol={activeSymbol}
                  blocksById={blocksById}
                  structure={structure}
                  onJumpToBlock={onJumpToBlock}
                  onInvalidAnchor={onInvalidAnchor}
                  onClose={() => onSelectSymbol(null)}
                />
              )}
            </div>
          )}
        </div>
      ) : (
        <div style={{ fontSize: 14, color: 'var(--fg-muted)' }}>暂无方法模块图数据。</div>
      )}
    </CardFrame>
  )
}
