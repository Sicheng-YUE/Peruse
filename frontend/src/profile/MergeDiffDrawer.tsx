import { useEffect, useMemo, useRef, useState } from 'react'
import { isApiRequestError, toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import { Icon } from '../components/Icon'
import { useFocusTrap } from '../lib/focus'
import { DISPLAY_FIELDS, findItem, isListField } from './fields'
import { allAddSelection, defaultSelection } from './selection'
import { CHANNEL_LABEL, FIELD_LABEL } from './labels'
import { ProfileNotice } from './ProfileNotice'
import { SourceChip } from './SourceChip'
import type { Candidate, CandidateBatch, ProfileClient, ResearchProfile } from './types'

const ACTION_LABEL: Record<Candidate['action'], string> = { add: '新增', replace: '替换', skip: '跳过' }
const REASON_LABEL = { duplicate: '已存在', protected: '手写或置顶条目受保护' } as const

/**
 * 合并审阅抽屉：按字段列出候选，逐项勾选后合入。
 *  - skip（重复 / 受保护）禁止勾选并说明原因
 *  - 单值字段同一时间最多选一项（像单选）
 *  - replace 显示原值 → 新值
 */
export function MergeDiffDrawer({
  batch,
  profile,
  client,
  busy,
  onMerged,
  onRefreshed,
  onClose,
}: {
  batch: CandidateBatch
  profile: ResearchProfile
  client: ProfileClient
  /** 画像正在保存时不能合入（修订号会变） */
  busy: boolean
  onMerged: (p: ResearchProfile) => void
  onRefreshed: (p: ResearchProfile) => void
  onClose: () => void
}) {
  const [selected, setSelected] = useState(() => defaultSelection(batch))
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ error: ApiError; hint?: string } | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useFocusTrap(panelRef, true)

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    panelRef.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      prev?.focus?.()
    }
  }, [onClose])

  const groups = useMemo(
    () => DISPLAY_FIELDS.map((f) => ({ field: f, items: batch.candidates.filter((c) => c.field === f) })).filter((g) => g.items.length > 0),
    [batch],
  )
  const selectable = batch.candidates.filter((c) => c.action !== 'skip')
  const skipped = batch.candidates.length - selectable.length
  const stale = batch.profile_revision !== profile.revision

  const toggle = (c: Candidate) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(c.id)) next.delete(c.id)
      else {
        if (!isListField(c.field)) for (const o of batch.candidates) if (o.field === c.field) next.delete(o.id)
        next.add(c.id)
      }
      return next
    })
  }

  const selectAllAdds = () => setSelected(allAddSelection(batch))
  const clear = () => setSelected(new Set())

  const submit = async () => {
    if (selected.size === 0) return
    setSubmitting(true)
    setError(null)
    try {
      const ids = batch.candidates.filter((c) => selected.has(c.id)).map((c) => c.id)
      const merged = await client.merge(profile.id, { batch_id: batch.id, revision: profile.revision, candidate_ids: ids })
      onMerged(merged)
    } catch (e) {
      const err = toApiError(e)
      if (isApiRequestError(e) && e.code === 'PROFILE_REVISION_CONFLICT') {
        try {
          const fresh = await client.getProfile(profile.id)
          onRefreshed(fresh)
          setError({
            error: err,
            hint: '已重新读取最新画像；这批候选基于旧版本，请关闭后重新导入。',
          })
        } catch {
          setError({
            error: err,
            hint: '尝试重新读取最新画像失败，请关闭后刷新页面再试。',
          })
        }
      } else {
        setError({ error: err })
      }
      setSubmitting(false)
    }
  }

  const expires = new Date(batch.expires_at)
  const unusable = error?.error.code === 'CANDIDATE_BATCH_UNAVAILABLE' || error?.error.code === 'PROFILE_REVISION_CONFLICT' || stale

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-fg/20" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="merge-title"
        aria-describedby="merge-desc"
        tabIndex={-1}
        className="relative flex h-full w-[min(560px,100vw)] flex-col border-l border-line bg-panel outline-none"
        data-testid="merge-drawer"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-pad" style={{ height: 52 }}>
          <h2 id="merge-title" className="xw-title truncate">
            合并审阅 · {CHANNEL_LABEL[batch.channel]}
          </h2>
          <button type="button" className="xw-btn xw-btn-ghost xw-btn-icon" onClick={onClose} aria-label="关闭合并审阅">
            <Icon name="close" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-pad">
          <p id="merge-desc" className="xw-meta text-fg-muted">
            合入到「{profile.name}」。勾选要保留的候选；没勾的随这批一起关闭。手写与置顶条目不会被外部来源替换。候选在{' '}
            {expires.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 前有效。
          </p>
          {batch.notice && (
            <div className="flex gap-2.5 rounded-ctl border border-warning-border bg-warning-bg p-3 text-fg" role="status" data-testid="batch-notice">
              <Icon name="alert" size={16} className="mt-0.5 shrink-0 text-warning" />
              <p className="xw-meta min-w-0 break-words text-fg">{batch.notice}</p>
            </div>
          )}
          {stale && !error && (
            <ProfileNotice
              error={{ code: 'PROFILE_REVISION_CONFLICT', message: '这批候选生成后画像又被改过。', retryable: false }}
              hint="当前页面已同步最新画像；这批候选无法再合入，请关闭后重新导入。"
            />
          )}
          {error && <ProfileNotice error={error.error} hint={error.hint} />}

          {batch.candidates.length === 0 ? (
            <p className="text-fg-muted" data-testid="merge-empty">
              这次没有提炼出候选条目。可以换一种导入方式，或直接在编辑区手写。
            </p>
          ) : selectable.length === 0 ? (
            <p className="text-fg-muted" data-testid="merge-nothing-new">
              提炼出的 {batch.candidates.length} 项都已在画像里或受保护，没有可以合入的新内容。
            </p>
          ) : null}

          {groups.map((g) => (
            <fieldset key={g.field} className="m-0 flex min-w-0 flex-col gap-1 border-0 border-t border-solid border-line p-0 pt-3" data-field={g.field}>
              <legend className="float-left mb-1 w-full font-semibold">
                {FIELD_LABEL[g.field]}
                {!isListField(g.field) && <span className="xw-meta ml-2 font-normal text-fg-muted">单值，最多选一项</span>}
              </legend>
              {g.items.map((c) => (
                <CandidateRow key={c.id} c={c} profile={profile} checked={selected.has(c.id)} onToggle={() => toggle(c)} />
              ))}
            </fieldset>
          ))}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-pad py-3">
          <span className="xw-meta mr-auto text-fg-muted" aria-live="polite">
            已选 {selected.size} / {selectable.length} 项{skipped > 0 ? ` · 跳过 ${skipped} 项` : ''}
          </span>
          {selectable.length > 0 && (
            <>
              <button type="button" className="xw-btn xw-btn-ghost" onClick={selectAllAdds}>
                勾选全部新增
              </button>
              <button type="button" className="xw-btn xw-btn-ghost" onClick={clear}>
                全不选
              </button>
            </>
          )}
          <button type="button" className="xw-btn" onClick={onClose}>
            {unusable ? '关闭' : '放弃'}
          </button>
          {!unusable && selectable.length > 0 && (
            <button
              type="button"
              className="xw-btn xw-btn-primary"
              disabled={selected.size === 0 || submitting || busy}
              onClick={() => void submit()}
              title={busy ? '画像正在保存，稍后再合入' : undefined}
            >
              {submitting && <Icon name="spinner" size={15} />}
              合入 {selected.size} 项
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function CandidateRow({ c, profile, checked, onToggle }: { c: Candidate; profile: ResearchProfile; checked: boolean; onToggle: () => void }) {
  const existing = c.existing_item_id ? findItem(profile, c.existing_item_id)?.item : undefined
  const skip = c.action === 'skip'
  const tone = c.action === 'replace' ? 'text-warning' : c.action === 'add' ? 'text-success' : 'text-fg-muted'
  return (
    <label
      className={`flex items-start gap-3 rounded-ctl px-2 py-2 ${skip ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-page'}`}
      data-action={c.action}
      data-candidate-id={c.id}
    >
      <input
        type="checkbox"
        className="mt-1.5 shrink-0 accent-[var(--xw-accent)]"
        checked={checked}
        disabled={skip}
        onChange={onToggle}
        aria-describedby={`${c.id}-meta`}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`xw-meta ${tone}`}>
            {ACTION_LABEL[c.action]}
            {c.reason ? ` · ${REASON_LABEL[c.reason]}` : ''}
          </span>
          <SourceChip source={c.source} />
        </div>
        {c.action === 'replace' && existing ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-fg-muted line-through">
              <span className="sr-only">原：</span>
              {existing.value}
            </span>
            <span className="text-fg">
              <span className="sr-only">新：</span>
              {c.value}
            </span>
          </div>
        ) : (
          <span className={skip ? 'text-fg-muted' : 'text-fg'}>{c.value}</span>
        )}
        <span id={`${c.id}-meta`} className="xw-meta text-fg-muted">
          {c.evidence ? `依据：${c.evidence.label}${c.evidence.page !== null ? ` · 第 ${c.evidence.page} 页` : ''}` : ''}
          {skip && c.reason === 'protected' && existing ? `${c.evidence ? '；' : ''}保留现有：「${existing.value}」` : ''}
        </span>
        {c.evidence?.sources && c.evidence.sources.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="candidate-sources">
            <span className="xw-meta text-fg-muted">来源：</span>
            {c.evidence.sources.map((s, idx) => (
              <span
                key={`${s.kind}-${s.label}-${idx}`}
                className="xw-meta max-w-full truncate rounded-ctl border border-line bg-page px-1.5 py-0.5 text-fg-muted"
                title={s.label}
              >
                {s.kind === 'tag' ? `#${s.label}` : s.label}
              </span>
            ))}
          </div>
        )}
      </div>
    </label>
  )
}
