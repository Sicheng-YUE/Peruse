import type { PaperBlock } from '../api/types'
import type { Structure } from '../api/v02Types'
import { CitationChip } from '../components/CitationChip'
import { Icon } from '../components/Icon'
import { Markdown } from '../guide/Markdown'
import { MathView } from '../guide/Math'
import { formatBlockCitationLabel, isBlockValid, type ResolvedSymbol } from './layout'

export interface SymbolChipProps {
  symbol: ResolvedSymbol
  active?: boolean
  onClick: () => void
}

/**
 * 可点击公式符号芯片（规格 §3.3）：
 * - 用 KaTeX MathML 渲染符号 LaTeX
 * - 无 AI 定义（仅候选符号）或 meaning.verification === 'unverified' 时显示虚线待核对样式，但仍可点击
 */
export function SymbolChip({ symbol, active = false, onClick }: SymbolChipProps) {
  const isCandidateOnly = symbol.entry === null
  const isUnverified = isCandidateOnly || symbol.entry?.meaning.verification === 'unverified'
  const cleanTex = symbol.latex.replace(/^\$+|\$+$/g, '')

  return (
    <button
      type="button"
      className={`symbol-chip${active ? ' active' : ''}${isUnverified ? ' unverified' : ''}`}
      aria-pressed={active}
      data-symbol-key={symbol.key}
      title={
        symbol.entry
          ? `${symbol.entry.name}${symbol.entry.shape ? ` (${symbol.entry.shape})` : ''}`
          : `候选符号（待核对）：${symbol.equationLabels[0] ?? '原文出现'}`
      }
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
    >
      <MathView tex={cleanTex} display={false} />
    </button>
  )
}

export interface SymbolPopoverProps {
  symbol: ResolvedSymbol
  blocksById: Map<string, PaperBlock>
  structure: Structure | null
  onJumpToBlock: (blockId: string, originLabel: string) => void
  onInvalidAnchor: (msg: string) => void
  onClose: () => void
}

/**
 * 符号速查弹层（规格 §3.3）：
 * - 有 AI 定义：显示符号、名称、含义、形状/维度、可点击出处（按 verification 区分实心/空心/灰点线）
 * - 无 AI 定义：候选符号仍可点，只显示「出现于 Eq.(n)」并标「待核对」
 */
export function SymbolPopover({
  symbol,
  blocksById,
  structure,
  onJumpToBlock,
  onInvalidAnchor,
  onClose,
}: SymbolPopoverProps) {
  const cleanTex = symbol.latex.replace(/^\$+|\$+$/g, '')
  const entry = symbol.entry

  if (!entry) {
    const firstBlock = symbol.occurrenceBlockIds.find((bid) => isBlockValid(bid, blocksById)) ?? null
    const eqText =
      symbol.equationLabels.length > 0
        ? `出现于 ${symbol.equationLabels.join('、')}`
        : firstBlock
          ? `出现于 ${formatBlockCitationLabel(firstBlock, blocksById, structure, '原文')}`
          : '出现于原文公式'

    return (
      <div
        className="symbol-popover block-unverified"
        role="region"
        aria-label="符号定义（待核对）"
        data-testid="symbol-popover"
      >
        <div className="symbol-popover-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong className="symbol-popover-title">
              <MathView tex={cleanTex} display={false} />
            </strong>
            <span className="encoding-label unverified" style={{ margin: 0 }}>
              待核对 · 暂无 AI 定义
            </span>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-square"
            style={{ width: 26, height: 26 }}
            onClick={onClose}
            aria-label="关闭符号定义"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        <div style={{ fontSize: 14, color: 'var(--fg-secondary)' }}>{eqText}</div>
        {firstBlock && (
          <div style={{ marginTop: 4 }}>
            <CitationChip
              label={formatBlockCitationLabel(firstBlock, blocksById, structure, eqText)}
              verification="anchored"
              onClick={() => onJumpToBlock(firstBlock, `符号 ${cleanTex}`)}
            />
          </div>
        )}
      </div>
    )
  }

  const targetBlock = entry.defined_in || entry.meaning.anchors[0] || ''
  const anchorValid = isBlockValid(targetBlock, blocksById)
  const verification = anchorValid ? entry.meaning.verification : 'unverified'
  const citeLabel = anchorValid
    ? formatBlockCitationLabel(targetBlock, blocksById, structure, '定义出处')
    : '出处已失效'

  return (
    <div
      className={`symbol-popover${verification === 'unverified' ? ' block-unverified' : ''}`}
      role="region"
      aria-label="符号定义"
      data-testid="symbol-popover"
    >
      <div className="symbol-popover-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong className="symbol-popover-title">
            <MathView tex={cleanTex} display={false} />
            <span> · {entry.name}</span>
          </strong>
          {entry.shape && <span className="symbol-shape-tag">{entry.shape}</span>}
        </div>
        <button
          type="button"
          className="icon-btn icon-btn-square"
          style={{ width: 26, height: 26 }}
          onClick={onClose}
          aria-label="关闭符号定义"
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      <div style={{ fontSize: 14, color: 'var(--fg-secondary)' }}>
        <Markdown text={entry.meaning.text} inline />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
        <CitationChip
          label={citeLabel}
          verification={verification}
          onClick={() => {
            if (anchorValid) onJumpToBlock(targetBlock, `符号 ${entry.name}`)
          }}
          onUnverifiedClick={() =>
            onInvalidAnchor(
              anchorValid
                ? `符号「${entry.name}」的含义尚未在原文核对（待核对）`
                : `符号「${entry.name}」的出处锚点已失效，无法跳转`,
            )
          }
        />
        {symbol.equationLabels.length > 0 && (
          <span style={{ fontSize: 14, color: 'var(--fg-muted)' }}>
            出现于 {symbol.equationLabels.slice(0, 3).join('、')}
          </span>
        )}
      </div>
    </div>
  )
}
