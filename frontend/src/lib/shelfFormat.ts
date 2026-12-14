import type { PaperV2 } from '../api/v02Types'

export function formatCardsStatus(paper: PaperV2): string | null {
  if (paper.status !== 'succeeded') return null
  const { cards_ready, cards_total } = paper.shelf
  // 组件层自防御：契约要求整数，但直接构造的数据（mock、测试）可能带 NaN、Infinity、小数、负数
  if (
    typeof cards_total !== 'number' ||
    !Number.isInteger(cards_total) ||
    typeof cards_ready !== 'number' ||
    !Number.isInteger(cards_ready) ||
    cards_total <= 0 ||
    cards_ready <= 0
  ) {
    return 'AI 导读未生成'
  }
  if (cards_ready >= cards_total) {
    return 'AI 导读已就绪'
  }
  return `AI 导读 ${Math.min(cards_ready, cards_total)}/${cards_total}`
}

/** 阅读进度（0–1 的小数）→ 0–100 的整数百分比；缺失、NaN、Infinity 按 0，越界钳位 */
export function progressPercent(progress: number | null | undefined): number {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return 0
  return Math.round(Math.min(1, Math.max(0, progress)) * 100)
}
