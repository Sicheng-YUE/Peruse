import { useState } from 'react'
import type {
  BlueprintContent,
  BlueprintStage,
  CardLifecycleState,
  EgressPlan,
  Structure,
} from '../api/v02Types'
import { CardFrame } from '../components/CardFrame'
import { CitationChip } from '../components/CitationChip'
import { formatAnchorLabel } from './geometry'

export interface BlueprintFlowProps {
  structure: Structure | null
  state: CardLifecycleState
  blueprint: Partial<BlueprintContent> | undefined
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

const STAGE_META: { key: 'problem' | 'method' | 'result' | 'limitation'; step: string; title: string }[] = [
  { key: 'problem', step: '01', title: '要解决什么问题' },
  { key: 'method', step: '02', title: '核心做法是什么' },
  { key: 'result', step: '03', title: '实验效果如何' },
  { key: 'limitation', step: '04', title: '边界与局限' },
]

function StageSkeleton({ title }: { title: string }) {
  return (
    <div className="skeleton-node" aria-busy="true">
      <div className="skeleton-node-title">{title}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
        <div className="skeleton-line" style={{ width: '95%' }} />
        <div className="skeleton-line" style={{ width: '80%' }} />
        <div className="skeleton-line" style={{ width: '60%' }} />
      </div>
    </div>
  )
}

/**
 * 四段骨架：问题 → 方法 → 结果 → 局限（规格 §3.2 & api-v02 §5）。
 * - 每段独立显示骨架 / 内容 / 待核对（SSE 分块到达时逐段替换）
 * - key_metric 为 null 时只显示文字，不编造数字
 * - limitation.items 中 basis="inferred" 标橙色「推断」
 */
export function BlueprintFlow({
  structure,
  state,
  blueprint,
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
}: BlueprintFlowProps) {
  const [showAllLimitations, setShowAllLimitations] = useState(false)
  const isStreaming = state === 'running' || state === 'queued'
  const hasAnyStage = Boolean(
    blueprint?.problem || blueprint?.method || blueprint?.result || blueprint?.limitation,
  )

  return (
    <CardFrame
      title="研究脉络"
      state={state}
      errorMessage={errorMessage}
      hasPreviousResult={hasPreviousResult}
      slow={slow}
      modelLabel={modelLabel}
      showChildrenWhileRunning={hasAnyStage}
      egressPlan={egressPlan}
      onRetry={onRetry}
      onCancel={onCancel}
      onSwitchModelRetry={onSwitchModelRetry}
      onOpenSettings={onOpenSettings}
      skeleton={
        <div className="skeleton-flow" data-testid="blueprint-skeleton">
          {STAGE_META.map((meta) => (
            <StageSkeleton key={meta.key} title={`${meta.step} · ${meta.title}`} />
          ))}
        </div>
      }
    >
      <div className="skeleton-flow" data-testid="blueprint-flow">
        {STAGE_META.map((meta) => {
          const stage = blueprint?.[meta.key] as Partial<BlueprintStage> | undefined
          const sentence = stage?.sentence
          if (!stage || !sentence) {
            return isStreaming ? (
              <StageSkeleton key={meta.key} title={`${meta.step} · ${meta.title}`} />
            ) : (
              <div key={meta.key} className="skeleton-node unverified">
                <div className="skeleton-node-title">
                  <span className="skeleton-step-num">{meta.step}</span>
                  {meta.title}
                </div>
                <p className="skeleton-node-text">暂无该段内容</p>
              </div>
            )
          }

          const { key_metric } = stage
          const isUnverified = sentence.verification === 'unverified'
          const isCaution =
            !isUnverified && (sentence.emphasis === 'caution' || sentence.emphasis === 'innovation')
          const anchor = Array.isArray(sentence.anchors) ? sentence.anchors[0] : undefined
          const targetTable =
            key_metric?.evidence?.kind === 'cell' && key_metric.evidence.table_id
              ? structure?.tables.find((t) => t.table_id === key_metric.evidence.table_id)
              : undefined
          const metricPage = key_metric?.evidence?.page ?? targetTable?.page ?? null
          const chipLabel = targetTable
            ? `${targetTable.label ?? targetTable.table_id}${targetTable.page ? ` · p.${targetTable.page}` : ''}`
            : formatAnchorLabel(
                structure,
                anchor ?? (key_metric?.evidence?.kind === 'text' ? key_metric.evidence.block_id : undefined),
                metricPage ? `出处 · p.${metricPage}` : '查看原文',
              )
          const limitationItems = Array.isArray(blueprint?.limitation?.items)
            ? blueprint.limitation.items
            : []
          const visibleLimitations =
            showAllLimitations || limitationItems.length <= 2 ? limitationItems : limitationItems.slice(0, 2)

          return (
            <div
              key={meta.key}
              className={`skeleton-node${isUnverified ? ' unverified' : isCaution ? ' caution' : ''}`}
              data-testid={`blueprint-stage-${meta.key}`}
            >
              <div>
                <div className="skeleton-node-head">
                  <span className="skeleton-node-title">
                    <span className="skeleton-step-num">{meta.step}</span>
                    {meta.title}
                  </span>
                    {sentence.emphasis === 'innovation' && !isUnverified && (
                      <span className="encoding-label caution" style={{ margin: 0 }}>
                        关键创新
                      </span>
                    )}
                    {sentence.emphasis === 'caution' && !isUnverified && (
                      <span className="encoding-label caution" style={{ margin: 0 }}>
                        需注意
                      </span>
                    )}
                  </div>
                  <p className="skeleton-node-text" style={{ marginTop: 6 }}>
                    {sentence.text}
                  </p>

                  {meta.key === 'limitation' && limitationItems.length > 0 && (
                    <>
                      <ul className="limitation-items">
                        {visibleLimitations.map((lim) => {
                          const limUnverified = lim.verification === 'unverified'
                          const limCaution =
                            !limUnverified && (lim.emphasis === 'caution' || lim.emphasis === 'innovation')
                          return (
                            <li
                              key={lim.id}
                              data-testid={`limitation-item-${lim.id}`}
                              className={
                                limUnverified
                                  ? 'unverified'
                                  : limCaution
                                    ? 'caution'
                                    : undefined
                              }
                            >
                              {limUnverified ? (
                                <span className="unverified-badge">待核对</span>
                              ) : (
                                lim.basis === 'inferred' && (
                                  <span
                                    className={`inferred-badge${limCaution ? ' caution' : ''}`}
                                    data-testid={`inferred-badge-${lim.id}`}
                                  >
                                    推断
                                  </span>
                                )
                              )}
                              <span>{lim.text}</span>
                            </li>
                          )
                        })}
                      </ul>
                      {limitationItems.length > 2 && (
                        <button
                          type="button"
                          className="cite-link"
                          style={{ marginTop: 8 }}
                          onClick={() => setShowAllLimitations((v) => !v)}
                        >
                          {showAllLimitations ? '收起局限条目' : `展开其余 ${limitationItems.length - 2} 条局限 ▾`}
                        </button>
                      )}
                    </>
                  )}
                </div>

                <div className="skeleton-node-foot">
                  {key_metric && key_metric.evidence?.display && (
                    <div
                      className={`skeleton-node-metric${isUnverified ? ' unverified' : ''}`}
                      data-testid={`blueprint-metric-${meta.key}`}
                    >
                      <span className="skeleton-metric-label">{key_metric.label}</span>
                      <span className="skeleton-metric-val">{key_metric.evidence.display}</span>
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <CitationChip
                      label={chipLabel}
                      verification={sentence.verification}
                      onClick={() => {
                        const cellId =
                          key_metric?.evidence?.kind === 'cell' ? key_metric.evidence.cell_id : undefined
                        const targetBlock =
                          targetTable?.block_id ??
                          (key_metric?.evidence?.kind === 'text' ? key_metric.evidence.block_id : undefined) ??
                          anchor
                        if (targetBlock) onDrillDown(targetBlock, `研究脉络 · ${meta.title}`, cellId)
                      }}
                      onUnverifiedClick={() =>
                        onNotify(`「${meta.title}」段落尚未在原文核对，已标灰待核对`)
                      }
                    />
                  </div>
                </div>
              </div>
          )
        })}
      </div>
    </CardFrame>
  )
}
