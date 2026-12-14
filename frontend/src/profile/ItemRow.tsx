import { useState, type FormEvent } from 'react'
import { charCount, isEffectivelyHidden } from './fields'
import { SOURCE_LABEL } from './labels'
import { ProfileIcon } from './ProfileIcon'
import { SourceChip } from './SourceChip'
import type { ProfileItem, ResearchProfile } from './types'

export interface ItemRowActions {
  onEdit: (value: string) => void
  onTogglePin: () => void
  onToggleHidden: () => void
  onDelete: () => void
}

/**
 * 一个画像条目：来源芯片 + 文本 + 置顶 / 隐藏 / 编辑 / 删除。
 * 置顶条目受保护：要先取消置顶才能删除（外部来源合入也不会改动它）。
 */
export function ItemRow({
  item,
  profile,
  maxLength,
  multiline = false,
  actions,
}: {
  item: ProfileItem
  profile: Pick<ResearchProfile, 'hidden_sources'>
  maxLength: number
  multiline?: boolean
  actions: ItemRowActions
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(item.value)
  const hidden = isEffectivelyHidden(item, profile)
  const sourceHidden = profile.hidden_sources.includes(item.source)
  const n = charCount(draft)
  const valid = n >= 1 && n <= maxLength

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (!valid) return
    if (draft.trim() !== item.value) actions.onEdit(draft.trim())
    setEditing(false)
  }

  if (editing) {
    return (
      <li className="flex flex-col gap-1.5 py-1.5">
        <form className="flex items-start gap-2" onSubmit={submit}>
          {multiline ? (
            <textarea
              className="xw-input min-h-[88px] flex-1 py-1.5"
              value={draft}
              autoFocus
              aria-label="编辑条目"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
            />
          ) : (
            <input
              className="xw-input flex-1"
              value={draft}
              autoFocus
              aria-label="编辑条目"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
            />
          )}
          <button type="submit" className="xw-btn xw-btn-primary" disabled={!valid}>
            保存
          </button>
          <button type="button" className="xw-btn" onClick={() => setEditing(false)}>
            取消
          </button>
        </form>
        {item.source !== 'manual' && <p className="xw-meta text-fg-muted">改动后这一条会变成手写条目并置顶。</p>}
        {!valid && <p className="xw-meta text-error">需要 1–{maxLength} 字。</p>}
      </li>
    )
  }

  return (
    <li className="group flex items-start gap-2 py-1.5" data-item-id={item.id} data-hidden={hidden || undefined}>
      <SourceChip source={item.source} hidden={hidden} />
      <span className={`min-w-0 flex-1 break-words ${hidden ? 'text-fg-muted' : 'text-fg'}`}>
        {item.value}
        {item.pinned && <span className="sr-only">（已置顶）</span>}
        {hidden && (
          <span className="xw-meta ml-2 text-fg-muted">{sourceHidden ? `已随「${SOURCE_LABEL[item.source]}」来源隐藏` : '已隐藏'}</span>
        )}
      </span>
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          className={`xw-btn xw-btn-ghost xw-btn-icon ${item.pinned ? 'text-accent' : 'text-fg-muted'}`}
          aria-pressed={item.pinned}
          aria-label={item.pinned ? `取消置顶「${item.value}」` : `置顶「${item.value}」`}
          title={item.pinned ? '已置顶保护：外部导入不会替换它；取消置顶后才能删除' : '置顶保护'}
          onClick={actions.onTogglePin}
        >
          <ProfileIcon name="pin" />
        </button>
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon text-fg-muted"
          aria-pressed={item.hidden}
          aria-label={item.hidden ? `恢复「${item.value}」` : `隐藏「${item.value}」`}
          title={item.hidden ? '恢复（参与生成）' : '隐藏（不参与生成，可随时恢复）'}
          onClick={actions.onToggleHidden}
        >
          <ProfileIcon name={item.hidden ? 'eye-off' : 'eye'} />
        </button>
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon text-fg-muted"
          aria-label={`编辑「${item.value}」`}
          title="编辑"
          onClick={() => {
            setDraft(item.value)
            setEditing(true)
          }}
        >
          <ProfileIcon name="edit" />
        </button>
        <button
          type="button"
          className="xw-btn xw-btn-ghost xw-btn-icon text-fg-muted"
          aria-label={`删除「${item.value}」`}
          title={item.pinned ? '置顶条目受保护，先取消置顶再删除' : '删除'}
          disabled={item.pinned}
          onClick={actions.onDelete}
        >
          <ProfileIcon name="trash" />
        </button>
      </div>
    </li>
  )
}
