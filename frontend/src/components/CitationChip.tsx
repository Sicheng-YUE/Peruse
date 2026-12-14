import type { Verification } from '../api/v02Types'

export interface CitationChipProps {
  label: string
  verification?: Verification
  onClick?: () => void
  onUnverifiedClick?: () => void
}

/**
 * 出处芯片（规格 §5.4）：
 * - verified：实心/主色描边，可点击跳转原文
 * - anchored：空心，可点击跳转原文
 * - unverified：灰色点线，标「待核对」，点击仅提示不跳转
 */
export function CitationChip({
  label,
  verification = 'verified',
  onClick,
  onUnverifiedClick,
}: CitationChipProps) {
  if (verification === 'unverified') {
    return (
      <button
        type="button"
        className="cite-chip unverified"
        onClick={onUnverifiedClick}
        aria-label={`待核对出处：${label}`}
        title="该出处尚未在原文中核对"
      >
        <span>待核对 · {label}</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      className={`cite-chip ${verification}`}
      onClick={onClick}
      aria-label={verification === 'verified' ? `已核对出处：${label}` : `关联出处：${label}`}
      title={verification === 'verified' ? '已在原文核对，点击定位' : '已关联出处，点击定位'}
    >
      <span>{label}</span>
    </button>
  )
}
