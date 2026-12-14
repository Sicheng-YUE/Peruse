import { useId, useState, type FormEvent } from 'react'
import { charCount, isListField, normalizeValue, sortPinnedFirst } from './fields'
import { ItemRow } from './ItemRow'
import { BRIEF_MAX, FIELD_HINT, FIELD_LABEL, ITEM_MAX, LIST_MAX, PERSONA_SUGGESTIONS } from './labels'
import { addItem, editValue, removeItem, toggleHidden, togglePin } from './ops'
import { ProfileIcon } from './ProfileIcon'
import type { ProfileOp } from './useProfileEditor'
import type { ProfileField, ResearchProfile } from './types'

/** 结构化编辑区的一个字段：列表字段可增删，单值字段（当前课题、阅读级别）最多一条 */
export function FieldSection({ field, profile, apply }: { field: ProfileField; profile: ResearchProfile; apply: (op: ProfileOp) => void }) {
  const headingId = useId()
  const listId = useId()
  const list = isListField(field)
  const items = list ? sortPinnedFirst(profile[field]) : profile[field] ? [profile[field]] : []
  const max = field === 'current_project_brief' ? BRIEF_MAX : ITEM_MAX
  const multiline = field === 'current_project_brief'
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)

  const canAdd = list ? items.length < LIST_MAX : items.length === 0

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const v = draft.trim()
    const n = charCount(v)
    if (n === 0) return
    if (n > max) return setError(`最多 ${max} 字。`)
    if (list && items.some((it) => normalizeValue(it.value) === normalizeValue(v))) return setError(`「${v}」已经在列表里了。`)
    apply(addItem(field, v))
    setDraft('')
    setError(null)
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1 border-t border-line pt-4" data-field={field}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 id={headingId} className="font-semibold">
          {FIELD_LABEL[field]}
        </h3>
        {list && items.length > 0 && <span className="xw-meta text-fg-muted">{items.length} 项</span>}
      </div>
      <p className="xw-meta text-fg-muted">{FIELD_HINT[field]}</p>
      {items.length > 0 && (
        <ul className="flex flex-col" aria-label={FIELD_LABEL[field]}>
          {items.map((it) => (
            <ItemRow
              key={it.id}
              item={it}
              profile={profile}
              maxLength={max}
              multiline={multiline}
              actions={{
                onEdit: (v) => apply(editValue(field, it.id, v)),
                onTogglePin: () => apply(togglePin(field, it.id)),
                onToggleHidden: () => apply(toggleHidden(field, it.id)),
                onDelete: () => apply(removeItem(field, it.id)),
              }}
            />
          ))}
        </ul>
      )}
      {canAdd && (
        <form className="mt-1 flex items-start gap-2" onSubmit={submit}>
          {multiline ? (
            <textarea
              className="xw-input min-h-[72px] flex-1 py-1.5"
              placeholder="写下当前课题、核心问题与待解痛点"
              value={draft}
              aria-label={`填写${FIELD_LABEL[field]}`}
              onChange={(e) => {
                setDraft(e.target.value)
                setError(null)
              }}
            />
          ) : (
            <input
              className="xw-input flex-1"
              placeholder={list ? '输入后按 Enter 添加' : '如：硕博精读'}
              value={draft}
              list={field === 'persona_level' ? listId : undefined}
              aria-label={list ? `添加到${FIELD_LABEL[field]}` : `填写${FIELD_LABEL[field]}`}
              onChange={(e) => {
                setDraft(e.target.value)
                setError(null)
              }}
            />
          )}
          {field === 'persona_level' && (
            <datalist id={listId}>
              {PERSONA_SUGGESTIONS.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          )}
          <button type="submit" className="xw-btn" disabled={charCount(draft) === 0}>
            <ProfileIcon name="plus" /> 添加
          </button>
        </form>
      )}
      {error && (
        <p className="xw-meta text-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
