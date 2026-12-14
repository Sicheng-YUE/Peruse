import { useCallback, useState, type FormEvent } from 'react'
import { Icon } from '../components/Icon'
import { allItems, charCount, DISPLAY_FIELDS } from './fields'
import { ImportBar } from './ImportBar'
import { NAME_MAX, SOURCE_LABEL } from './labels'
import { MergeDiffDrawer } from './MergeDiffDrawer'
import { rename, toggleSource } from './ops'
import { FieldSection } from './FieldSection'
import { ProfileIcon } from './ProfileIcon'
import { ProfileNotice } from './ProfileNotice'
import { useProfileEditor, type SaveState } from './useProfileEditor'
import { PROFILE_SOURCES, type CandidateBatch, type ProfileClient, type ResearchProfile } from './types'

function SaveIndicator({ state }: { state: SaveState }) {
  if (state.kind === 'saving')
    return (
      <span className="xw-meta inline-flex items-center gap-1 text-fg-muted" role="status">
        <Icon name="spinner" size={14} /> 保存中…
      </span>
    )
  if (state.kind === 'saved')
    return (
      <span className="xw-meta inline-flex items-center gap-1 text-success" role="status">
        <Icon name="check" size={14} /> 已保存
      </span>
    )
  return null
}

/** 右侧：一个档案的导入条与结构化编辑区 */
export function ProfileEditor({
  server,
  client,
  isActive,
  onServer,
  onSetActive,
  onDelete,
  enablePaperLibrary = false,
}: {
  server: ResearchProfile
  client: ProfileClient
  isActive: boolean
  onServer: (p: ResearchProfile) => void
  onSetActive: () => Promise<void>
  onDelete: () => Promise<void>
  enablePaperLibrary?: boolean
}) {
  const { profile, apply, save, busy, clearError } = useProfileEditor(server, client, onServer)
  const [batch, setBatch] = useState<CandidateBatch | null>(null)
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState(profile.name)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [pendingAction, setPendingAction] = useState<'active' | 'delete' | null>(null)
  const [mergedNote, setMergedNote] = useState<string | null>(null)

  const items = allItems(profile)
  const counts = PROFILE_SOURCES.map((s) => ({ source: s, count: items.filter((i) => i.source === s).length })).filter(
    // v0.2 默认关闭 PaperLibrary 渠道：没有历史条目时不展示该来源开关
    ({ source, count }) => enablePaperLibrary || source !== 'paperlibrary' || count > 0,
  )

  const submitName = (e: FormEvent) => {
    e.preventDefault()
    const n = charCount(nameDraft)
    if (n < 1 || n > NAME_MAX) return
    if (nameDraft.trim() !== profile.name) apply(rename(nameDraft.trim()))
    setEditingName(false)
  }

  const closeDrawer = useCallback(() => setBatch(null), [])
  const onMerged = useCallback(
    (p: ResearchProfile) => {
      const added = allItems(p).length - allItems(server).length
      clearError()
      onServer(p)
      setBatch(null)
      setMergedNote(added > 0 ? `已合入，画像新增 ${added} 项。` : '已合入。')
    },
    [clearError, onServer, server],
  )
  const onRefreshed = useCallback(
    (p: ResearchProfile) => {
      clearError()
      onServer(p)
    },
    [clearError, onServer],
  )

  const run = async (kind: 'active' | 'delete', fn: () => Promise<void>) => {
    setPendingAction(kind)
    try {
      await fn()
    } finally {
      setPendingAction(null)
      setConfirmDelete(false)
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-5 p-pad" data-testid="profile-editor" data-profile-id={profile.id}>
      <header className="flex flex-wrap items-center gap-3">
        {editingName ? (
          <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={submitName}>
            <input
              className="xw-input min-w-0 flex-1"
              value={nameDraft}
              autoFocus
              aria-label="档案名"
              onChange={(e) => setNameDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setEditingName(false)}
            />
            <button type="submit" className="xw-btn xw-btn-primary" disabled={charCount(nameDraft) < 1 || charCount(nameDraft) > NAME_MAX}>
              保存
            </button>
            <button type="button" className="xw-btn" onClick={() => setEditingName(false)}>
              取消
            </button>
          </form>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <h1 className="xw-title truncate">{profile.name}</h1>
            <button
              type="button"
              className="xw-btn xw-btn-ghost xw-btn-icon text-fg-muted"
              aria-label="重命名档案"
              title="重命名"
              onClick={() => {
                setNameDraft(profile.name)
                setEditingName(true)
              }}
            >
              <ProfileIcon name="edit" />
            </button>
          </div>
        )}
        <SaveIndicator state={save} />
        {isActive ? (
          <span className="xw-meta inline-flex items-center gap-1 text-accent" data-testid="active-badge">
            <Icon name="check" size={14} /> 当前档案
          </span>
        ) : (
          <button type="button" className="xw-btn" disabled={pendingAction !== null} onClick={() => void run('active', onSetActive)}>
            {pendingAction === 'active' && <Icon name="spinner" size={15} />}
            设为当前
          </button>
        )}
        {confirmDelete ? (
          <span className="inline-flex items-center gap-2" role="group" aria-label="确认删除">
            <span className="xw-meta text-error">删除后无法恢复</span>
            <button type="button" className="xw-btn text-error" disabled={pendingAction !== null} onClick={() => void run('delete', onDelete)}>
              {pendingAction === 'delete' && <Icon name="spinner" size={15} />}
              确认删除
            </button>
            <button type="button" className="xw-btn" onClick={() => setConfirmDelete(false)}>
              取消
            </button>
          </span>
        ) : (
          <button type="button" className="xw-btn xw-btn-ghost xw-btn-icon text-fg-muted" aria-label="删除档案" title="删除档案" onClick={() => setConfirmDelete(true)}>
            <ProfileIcon name="trash" />
          </button>
        )}
      </header>

      {save.kind === 'error' && <ProfileNotice error={save.error} hint={save.hint} />}

      <ImportBar
        client={client}
        profileId={profile.id}
        enablePaperLibrary={enablePaperLibrary}
        onBatch={(b) => {
          setMergedNote(null)
          setBatch(b)
        }}
      />
      {mergedNote && (
        <p className="xw-meta inline-flex items-center gap-1 text-success" role="status">
          <Icon name="check" size={14} /> {mergedNote}
        </p>
      )}

      <section className="flex flex-col gap-2" aria-labelledby="source-visibility-title">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 id="source-visibility-title" className="font-semibold">
            来源
          </h2>
          <p className="xw-meta text-fg-muted">关掉某个来源后，它的条目仍在这里，但不参与生成；随时可以打开。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {counts.map(({ source, count }) => {
            const shown = !profile.hidden_sources.includes(source)
            return (
              <button
                key={source}
                type="button"
                className={`xw-btn ${shown ? '' : 'text-fg-muted'}`}
                aria-pressed={shown}
                onClick={() => apply(toggleSource(source))}
                title={shown ? `隐藏「${SOURCE_LABEL[source]}」来源的全部条目` : `恢复「${SOURCE_LABEL[source]}」来源`}
                data-source={source}
              >
                <ProfileIcon name={shown ? 'eye' : 'eye-off'} size={15} />
                <span className={shown ? '' : 'line-through'}>{SOURCE_LABEL[source]}</span>
                <span className="text-fg-muted">{count}</span>
              </button>
            )
          })}
        </div>
      </section>

      <div className="flex flex-col gap-4">
        {items.length === 0 && (
          <p className="rounded-panel border border-dashed border-line p-4 text-fg-muted" data-testid="profile-blank">
            这个档案还是空的。用上方任一方式导入，或直接在下面逐项手写。手写条目默认置顶，外部导入不会替换它们。
          </p>
        )}
        {DISPLAY_FIELDS.map((f) => (
          <FieldSection key={f} field={f} profile={profile} apply={apply} />
        ))}
      </div>

      {batch && (
        <MergeDiffDrawer
          key={batch.id}
          batch={batch}
          profile={server}
          client={client}
          busy={busy}
          onMerged={onMerged}
          onRefreshed={onRefreshed}
          onClose={closeDrawer}
        />
      )}
    </div>
  )
}
