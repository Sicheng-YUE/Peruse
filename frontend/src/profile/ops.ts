import { isListField, tempItemId } from './fields'
import type { ProfileOp } from './useProfileEditor'
import type { ProfileField, ProfileItem, ProfileSource, ResearchProfile } from './types'

function mapItem(p: ResearchProfile, field: ProfileField, id: string, fn: (it: ProfileItem) => ProfileItem | null): ResearchProfile {
  if (isListField(field)) {
    const list = p[field].flatMap((it) => {
      if (it.id !== id) return [it]
      const r = fn(it)
      return r ? [r] : []
    })
    return { ...p, [field]: list }
  }
  const cur = p[field]
  if (!cur || cur.id !== id) return p
  return { ...p, [field]: fn(cur) }
}

/** 文本改动 = 手写修改：来源变为手写并置顶（契约「档案与直接编辑」） */
export const editValue =
  (field: ProfileField, id: string, value: string): ProfileOp =>
  (p) =>
    mapItem(p, field, id, (it) => ({ ...it, value, source: 'manual', pinned: true }))

export const togglePin =
  (field: ProfileField, id: string): ProfileOp =>
  (p) =>
    mapItem(p, field, id, (it) => ({ ...it, pinned: !it.pinned }))

export const toggleHidden =
  (field: ProfileField, id: string): ProfileOp =>
  (p) =>
    mapItem(p, field, id, (it) => ({ ...it, hidden: !it.hidden }))

export const removeItem =
  (field: ProfileField, id: string): ProfileOp =>
  (p) =>
    mapItem(p, field, id, () => null)

export const addItem =
  (field: ProfileField, value: string): ProfileOp =>
  (p) => {
    const it: ProfileItem = { id: tempItemId(), value, source: 'manual', pinned: true, hidden: false }
    return isListField(field) ? { ...p, [field]: [...p[field], it] } : { ...p, [field]: it }
  }

export const rename =
  (name: string): ProfileOp =>
  (p) => ({ ...p, name })

export const toggleSource =
  (source: ProfileSource): ProfileOp =>
  (p) => ({
    ...p,
    hidden_sources: p.hidden_sources.includes(source) ? p.hidden_sources.filter((s) => s !== source) : [...p.hidden_sources, source],
  })
