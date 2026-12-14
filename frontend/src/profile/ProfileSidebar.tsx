import { useState, type FormEvent } from 'react'
import { Icon } from '../components/Icon'
import { charCount } from './fields'
import { NAME_MAX } from './labels'
import { ProfileIcon } from './ProfileIcon'
import type { ResearchProfile } from './types'

/** 左侧档案列表 + 新建 */
export function ProfileSidebar({
  items,
  activeId,
  selectedId,
  onSelect,
  onCreate,
  creating,
}: {
  items: ResearchProfile[]
  activeId: string | null
  selectedId: string | null
  onSelect: (id: string) => void
  onCreate: (name: string) => Promise<boolean>
  creating: boolean
}) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const n = charCount(name)
  const valid = n >= 1 && n <= NAME_MAX

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!valid || creating) return
    if (await onCreate(name.trim())) {
      setName('')
      setOpen(false)
    }
  }

  return (
    <aside className="flex shrink-0 flex-col border-b border-line bg-chrome md:w-[260px] md:border-r md:border-b-0" aria-label="画像档案">
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <h2 className="font-semibold">档案</h2>
        <span className="xw-meta text-fg-muted">{items.length} 个</span>
      </div>
      <nav aria-label="档案列表" className="flex flex-col gap-0.5 px-2">
        {items.map((p) => {
          const selected = p.id === selectedId
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => onSelect(p.id)}
              aria-current={selected ? 'page' : undefined}
              className={`flex items-center gap-2 rounded-ctl border-l-[3px] px-3 py-2 text-left ${
                selected ? 'border-accent bg-panel text-fg' : 'border-transparent text-fg hover:bg-panel'
              }`}
            >
              <ProfileIcon name="person" className="shrink-0 text-fg-muted" />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {p.id === activeId && (
                <span className="xw-meta inline-flex items-center gap-0.5 text-accent" title="当前档案：精读时使用">
                  <Icon name="check" size={14} />
                  当前
                </span>
              )}
            </button>
          )
        })}
      </nav>
      <div className="p-2">
        {open ? (
          <form className="flex flex-col gap-2 rounded-ctl border border-line bg-panel p-3" onSubmit={(e) => void submit(e)}>
            <label htmlFor="new-profile-name" className="xw-meta text-fg-muted">
              档案名
            </label>
            <input
              id="new-profile-name"
              className="xw-input"
              value={name}
              autoFocus
              maxLength={NAME_MAX * 2}
              placeholder="如：探索方向 · LLM Agent 评测"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
            />
            {n > NAME_MAX && <p className="xw-meta text-error">最多 {NAME_MAX} 字。</p>}
            <div className="flex gap-2">
              <button type="submit" className="xw-btn xw-btn-primary" disabled={!valid || creating}>
                {creating && <Icon name="spinner" size={15} />}
                创建
              </button>
              <button type="button" className="xw-btn" onClick={() => setOpen(false)}>
                取消
              </button>
            </div>
          </form>
        ) : (
          <button type="button" className="xw-btn w-full" onClick={() => setOpen(true)}>
            <ProfileIcon name="plus" /> 新建档案
          </button>
        )}
      </div>
    </aside>
  )
}
