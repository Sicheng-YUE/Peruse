import {
  LIST_FIELDS,
  SINGLE_FIELDS,
  type EditableItem,
  type ListField,
  type ProfileField,
  type ProfileItem,
  type ResearchProfile,
} from './types'

/** 编辑区与合并抽屉里字段的显示顺序 */
export const DISPLAY_FIELDS: ProfileField[] = [
  'primary_domains',
  'interest_topics',
  'current_project_brief',
  'familiar_background',
  'reference_anchors',
  'focus_dimensions',
  'persona_level',
]

export function isListField(f: ProfileField): f is ListField {
  return (LIST_FIELDS as string[]).includes(f)
}

/** 置顶条目排在前面，同组内保持原顺序 */
export function sortPinnedFirst(items: ProfileItem[]): ProfileItem[] {
  return [...items.filter((i) => i.pinned), ...items.filter((i) => !i.pinned)]
}

/** 契约：有效隐藏 = item.hidden || hidden_sources 包含其来源 */
export function isEffectivelyHidden(item: ProfileItem, profile: Pick<ResearchProfile, 'hidden_sources'>): boolean {
  return item.hidden || profile.hidden_sources.includes(item.source)
}

export function allItems(p: ResearchProfile): ProfileItem[] {
  return [
    ...SINGLE_FIELDS.flatMap((f) => (p[f] ? [p[f]] : [])),
    ...LIST_FIELDS.flatMap((f) => p[f]),
  ]
}

export function findItem(p: ResearchProfile, id: string): { field: ProfileField; item: ProfileItem } | null {
  for (const f of SINGLE_FIELDS) if (p[f]?.id === id) return { field: f, item: p[f] }
  for (const f of LIST_FIELDS) {
    const item = p[f].find((x) => x.id === id)
    if (item) return { field: f, item }
  }
  return null
}

/** 前端暂存的新条目 id 前缀：发给后端时去掉 id，由后端创建手写条目 */
export const TEMP_PREFIX = 'tmp-'
let seq = 0
export function tempItemId(): string {
  seq += 1
  return `${TEMP_PREFIX}${Date.now().toString(36)}-${seq}`
}

export function toEditable(item: ProfileItem): EditableItem {
  if (item.id.startsWith(TEMP_PREFIX)) return { value: item.value, pinned: item.pinned, hidden: item.hidden }
  return { id: item.id, value: item.value, pinned: item.pinned, hidden: item.hidden }
}

/** 契约：按去除首尾空白后的 Unicode 字符数计 */
export function charCount(text: string): number {
  return [...text.trim()].length
}

/** 契约的重复判定：NFKC + 大小写折叠 + 连续空白折叠 */
export function normalizeValue(s: string): string {
  return s.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
}
