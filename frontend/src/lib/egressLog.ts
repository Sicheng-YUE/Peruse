import type { EgressLogItem, EgressLogUse } from '../api/v02Types'

/** 设置抽屉列出的条数上限（规格 §6.4：最近 100 次模型调用） */
export const EGRESS_LOG_LIMIT = 100

const USE_LABELS: Record<EgressLogUse, string> = {
  cards: 'AI 导读卡片',
  relevance: '章节相关度',
  selection_qa: '划词问答',
  profile_extract: '画像提取',
  connectivity_test: '连接测试',
  guide: '旧版导览',
}

const CARD_LABELS: Record<string, string> = {
  blueprint: '骨架',
  claims: '宣称 × 证据',
  modules: '方法模块图',
  symbols: '符号速查',
  relevance: '章节相关度',
}

/** 用途列：卡片带上具体卡片名（热区卡片统一写「图热区」），其余用途用固定名称 */
export function egressUseLabel(item: Pick<EgressLogItem, 'use' | 'card'>): string {
  const base = USE_LABELS[item.use] ?? item.use
  if (item.use !== 'cards' || !item.card) return base
  const card = item.card.startsWith('hotspots:') ? '图热区' : (CARD_LABELS[item.card] ?? item.card)
  return `${base} · ${card}`
}

/** 本地时间 `MM-DD HH:mm:ss`；解析不了时原样返回 */
export function formatEgressTime(at: string): string {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return at
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** token 数：整数加千分位，缺失（上游未返回用量）显示「—」 */
export function formatTokens(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
  return Math.max(0, Math.trunc(n)).toLocaleString('en-US')
}
