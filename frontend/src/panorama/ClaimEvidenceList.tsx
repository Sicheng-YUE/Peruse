import { useState } from 'react'
import type {
  CardLifecycleState,
  ClaimComparison,
  ClaimEntry,
  ClaimsContent,
  EgressPlan,
  Structure,
} from '../api/v02Types'
import { CardFrame } from '../components/CardFrame'
import { CitationChip } from '../components/CitationChip'
import { computeColumnMax, findTableById } from './geometry'

const MAX_VISIBLE_COMPARISONS = 5

function formatComparisonDisplay(cmp: ClaimComparison, needsColTag: boolean): { primary: string; sub: string | null } {
  const col = cmp.resolved?.col_header?.trim() || null
  const primary = cmp.label.trim()
  if (needsColTag && col && !primary.toLowerCase().includes(col.toLowerCase())) {
    return { primary, sub: col }
  }
  return { primary, sub: null }
}

function resolveComparisonTarget(
  cmp: ClaimComparison,
  entry: ClaimEntry,
  structure: Structure | null,
): { blockId?: string; cellId?: string; origin: string } {
  const resolved = cmp.resolved
  const table = findTableById(structure?.tables, resolved?.table_id)
  const blockId =
    table?.block_id ??
    (resolved?.kind === 'text' ? resolved.block_id : undefined) ??
    entry.claim.anchors?.[0]
  const cellId = resolved?.kind === 'cell' ? resolved.cell_id : undefined
  const origin = `${table?.label ?? '原文'} · ${cmp.label}${resolved?.display ? ` (${resolved.display})` : ''}`
  return { blockId, cellId, origin }
}

export interface EvidenceBarsProps {
  entry: ClaimEntry
  comparisons: ClaimComparison[]
  structure: Structure | null
  needsColTag: boolean
  useStrictColumnMax: boolean
  onJumpToCell: (blockId: string, label: string, cellId?: string) => void
}

/**
 * 证据数字条（v2.0）：
 * - 单列时按表格同列最大值归一化；跨列同指标对比时按组内最大值归一化
 * - 行名重复或跨列对比时自动附带 col_header 副标签（如 τ=.25 / Base τ=.50）
 * - 点击任意行直达对应原表单元格或原文段落
 */
export function EvidenceBars({
  entry,
  comparisons,
  structure,
  needsColTag,
  useStrictColumnMax,
  onJumpToCell,
}: EvidenceBarsProps) {
  const isCautionClaim = entry.claim.emphasis === 'caution'
  const colMax = useStrictColumnMax
    ? computeColumnMax(structure?.tables, entry.comparisons)
    : Math.max(
        0,
        ...entry.comparisons.map((c) => Math.abs(c.resolved?.value ?? 0)),
      )

  return (
    <div className="bar-list" data-testid={`evidence-bars-${entry.id}`}>
      {comparisons.map((cmp: ClaimComparison, idx: number) => {
        if (!cmp.resolved) return null
        const rawVal = cmp.resolved.value ?? 0
        const pct = colMax > 0 ? Math.min(100, Math.max(2, (Math.abs(rawVal) / colMax) * 100)) : 0
        const barTone =
          isCautionClaim && cmp.role === 'ours'
            ? 'caution'
            : cmp.role === 'ours'
              ? 'ours'
              : ''
        const { primary, sub } = formatComparisonDisplay(cmp, needsColTag)
        const target = resolveComparisonTarget(cmp, entry, structure)

        return (
          <button
            key={`${entry.id}-${idx}-${cmp.label}-${sub ?? ''}`}
            type="button"
            className="bar-row bar-row-btn"
            onClick={() => target.blockId && onJumpToCell(target.blockId, target.origin, target.cellId)}
            title={`点击跳转 ${target.origin}`}
          >
            <span className={`bar-label${barTone ? ' strong' : ''}`}>
              <span className="bar-label-main">{primary}</span>
              {sub && <span className="bar-label-col">{sub}</span>}
            </span>
            <div className="bar-track" aria-hidden="true">
              <div className={`bar-fill${barTone ? ` ${barTone}` : ''}`} style={{ width: `${pct}%` }} />
            </div>
            <span className="bar-val">{cmp.resolved.display}</span>
          </button>
        )
      })}
    </div>
  )
}

export interface ClaimEvidenceListProps {
  structure: Structure | null
  state: CardLifecycleState
  claimsContent: Partial<ClaimsContent> | undefined
  errorMessage?: string | null
  hasPreviousResult?: boolean
  slow?: boolean
  modelLabel?: string | null
  egressPlan?: EgressPlan | null
  onRetry: () => void
  onCancel?: () => void
  onSwitchModelRetry: () => void
  onOpenSettings: () => void
  onDrillDown: (blockId: string, originLabel: string, cellId?: string) => void
  onNotify: (msg: string) => void
}

/**
 * 宣称 × 证据列表（v2.0）：
 * - 有 ≥2 条同量纲数值证据时即展示水平对比条，一眼看出高低差距
 * - 超过 5 条对比默认折叠，消灭 656px 畸高卡片和同行空白大洞
 * - 重复行名自动补齐 col_header；每条证据行均可点击直达原文/原表
 */
export function ClaimEvidenceList({
  structure,
  state,
  claimsContent,
  errorMessage,
  hasPreviousResult = false,
  slow = false,
  modelLabel = null,
  egressPlan,
  onRetry,
  onCancel,
  onSwitchModelRetry,
  onOpenSettings,
  onDrillDown,
  onNotify,
}: ClaimEvidenceListProps) {
  const [expandedClaims, setExpandedClaims] = useState<Record<string, boolean>>({})

  const claims = (Array.isArray(claimsContent?.claims) ? claimsContent.claims : [])
    .filter((entry) => Boolean(entry && typeof entry === 'object' && entry.claim))
    .map((entry) => ({
      ...entry,
      comparisons: Array.isArray(entry.comparisons)
        ? entry.comparisons.filter((cmp) => Boolean(cmp && typeof cmp === 'object' && cmp.evidence))
        : [],
    }))
  const hasStreamedClaims = claims.length > 0

  return (
    <CardFrame
      title="核心结论与实验对比"
      state={state}
      errorMessage={errorMessage}
      hasPreviousResult={hasPreviousResult}
      slow={slow}
      modelLabel={modelLabel}
      showChildrenWhileRunning={hasStreamedClaims}
      egressPlan={egressPlan}
      onRetry={onRetry}
      onCancel={onCancel}
      onSwitchModelRetry={onSwitchModelRetry}
      onOpenSettings={onOpenSettings}
      skeleton={
        <div className="claims-grid" data-testid="claims-skeleton">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="claim-card" aria-busy="true">
              <div className="skeleton-line" style={{ width: '85%' }} />
              <div className="skeleton-line" style={{ width: '65%' }} />
              <div className="skeleton-line" style={{ width: '92%', height: 10 }} />
              <div className="skeleton-line" style={{ width: '78%', height: 10 }} />
            </div>
          ))}
        </div>
      }
    >
      <div className="claims-grid" data-testid="claims-list">
        {claims.map((entry) => {
          const isUnverified = entry.claim.verification === 'unverified'
          const isCaution = !isUnverified && entry.claim.emphasis === 'caution'
          const isInnovation = !isUnverified && entry.claim.emphasis === 'innovation'
          const resolvedComparisons = entry.comparisons.filter((c) => Boolean(c.resolved))

          // 检查是否存在重复行名或多列对比，需要附带 col_header 消歧
          const labelCounts = new Map<string, number>()
          const distinctCols = new Set<string>()
          for (const c of resolvedComparisons) {
            const k = c.label.trim().toLowerCase()
            labelCounts.set(k, (labelCounts.get(k) ?? 0) + 1)
            if (c.resolved?.col_header) distinctCols.add(c.resolved.col_header)
          }
          const needsColTag =
            Array.from(labelCounts.values()).some((n) => n > 1) || distinctCols.size > 1

          // 只要有 ≥2 条合法数值对比（且数值量纲合理），就展示水平对比条
          const numericComparisons = resolvedComparisons.filter(
            (c) => typeof c.resolved?.value === 'number' && Number.isFinite(c.resolved.value),
          )
          const numericValues = numericComparisons.map((c) => Math.abs(c.resolved!.value!))
          const maxNum = numericValues.length ? Math.max(...numericValues) : 0
          const minPos = numericValues.filter((v) => v > 0).length
            ? Math.min(...numericValues.filter((v) => v > 0))
            : 0
          const reasonableScale = maxNum > 0 && (minPos === 0 || maxNum / minPos <= 500)
          const canDrawBars =
            (entry.bars && !isUnverified && resolvedComparisons.length >= 2) ||
            (numericComparisons.length >= 2 &&
              numericComparisons.length === resolvedComparisons.length &&
              reasonableScale)

          const isExpanded = Boolean(expandedClaims[entry.id])
          const visibleComparisons =
            isExpanded || resolvedComparisons.length <= MAX_VISIBLE_COMPARISONS
              ? resolvedComparisons
              : resolvedComparisons.slice(0, MAX_VISIBLE_COMPARISONS)
          const hiddenCount = resolvedComparisons.length - visibleComparisons.length

          const firstResolved = resolvedComparisons[0]?.resolved
          const matchedTable = findTableById(structure?.tables, firstResolved?.table_id)
          const targetAnchor = matchedTable?.block_id ?? entry.claim.anchors?.[0]
          const firstPage = matchedTable?.page ?? firstResolved?.page ?? null
          const chipLabel = matchedTable
            ? `${matchedTable.label ?? matchedTable.table_id}${matchedTable.page ? ` · p.${matchedTable.page}` : ''}`
            : firstPage
              ? `查看原文 · p.${firstPage}`
              : '查看出处'

          return (
            <article
              key={entry.id}
              className={`claim-card${isUnverified ? ' unverified-soft' : isCaution || isInnovation ? ' caution' : ''}`}
              data-testid={`claim-row-${entry.id}`}
            >
              <div className="claim-top">
                <div className="claim-head">
                  <h3 className="claim-title">{entry.claim.text}</h3>
                  {entry.metric?.name && <span className="claim-delta">{entry.metric.name}</span>}
                </div>
                {entry.claim.emphasis_reason && (isCaution || isInnovation) && (
                  <p className="claim-detail claim-emphasis-note" style={{ marginTop: 6 }}>
                    {isCaution ? '需注意：' : '关键创新：'}
                    {entry.claim.emphasis_reason}
                  </p>
                )}
              </div>

              {canDrawBars ? (
                <EvidenceBars
                  entry={entry}
                  comparisons={visibleComparisons}
                  structure={structure}
                  needsColTag={needsColTag}
                  useStrictColumnMax={Boolean(entry.bars)}
                  onJumpToCell={onDrillDown}
                />
              ) : resolvedComparisons.length > 0 ? (
                <div className="evidence-quotes" data-testid={`evidence-quotes-${entry.id}`}>
                  {visibleComparisons.map((cmp, idx) => {
                    const { primary, sub } = formatComparisonDisplay(cmp, needsColTag)
                    const target = resolveComparisonTarget(cmp, entry, structure)
                    return (
                      <button
                        key={`${entry.id}-q-${idx}`}
                        type="button"
                        className="evidence-quote-row evidence-quote-btn"
                        onClick={() => target.blockId && onDrillDown(target.blockId, target.origin, target.cellId)}
                        title={`点击跳转 ${target.origin}`}
                      >
                        <span className="evidence-quote-label">
                          {primary}
                          {sub && <span className="bar-label-col">{sub}</span>}
                        </span>
                        <span className="evidence-quote-val">{cmp.resolved?.display}</span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="evidence-empty-note">
                  该结论基于正文定性论述，点击下方可直达原文核对。
                </div>
              )}

              {resolvedComparisons.length > MAX_VISIBLE_COMPARISONS && (
                <button
                  type="button"
                  className="cite-link claim-expand-btn"
                  onClick={() =>
                    setExpandedClaims((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))
                  }
                >
                  {isExpanded ? '收起对比列表' : `展开其余 ${hiddenCount} 项对比 ▾`}
                </button>
              )}

              <div className="claim-footer">
                {isUnverified && (
                  <span
                    className="claim-unverified-hint"
                    title="部分数值来自正文叙述或低置信表格，建议点击右侧出处直接核对原文"
                  >
                    部分数据需核对原文
                  </span>
                )}
                <CitationChip
                  label={chipLabel}
                  verification={targetAnchor ? (isUnverified ? 'anchored' : entry.claim.verification) : 'unverified'}
                  onClick={() => targetAnchor && onDrillDown(targetAnchor, `全景 · ${entry.claim.text}`)}
                  onUnverifiedClick={() => onNotify('该宣称尚未在原表核对，已标灰待核对')}
                />
              </div>
            </article>
          )
        })}
      </div>
    </CardFrame>
  )
}
