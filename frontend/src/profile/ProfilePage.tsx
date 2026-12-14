import { useState, type FormEvent } from 'react'
import { toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import { Icon } from '../components/Icon'
import { useProfileApi } from './context'
import { charCount } from './fields'
import { NAME_MAX } from './labels'
import { ProfileEditor } from './ProfileEditor'
import { ProfileNotice } from './ProfileNotice'
import { ProfileSidebar } from './ProfileSidebar'
import { useProfiles } from './useProfiles'

/** 「我的研究画像」页（调研报告 §5.2.1 第 3 项）：左侧档案列表，右侧导入条与结构化编辑区 */
export function ProfilePage({ enablePaperLibrary = false }: { enablePaperLibrary?: boolean } = {}) {
  const client = useProfileApi()
  const store = useProfiles(client)
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [actionError, setActionError] = useState<ApiError | null>(null)

  if (!client) {
    return (
      <main className="mx-auto w-full max-w-[960px] p-pad">
        <p className="text-fg-muted">研究画像服务不可用。</p>
      </main>
    )
  }

  const { items, activeId, loadError } = store

  if (items === null && loadError) {
    return (
      <main className="mx-auto w-full max-w-[960px] p-pad">
        <ProfileNotice
          compact={false}
          error={loadError}
          actions={
            <button type="button" className="xw-btn" onClick={() => void store.reload()}>
              <Icon name="retry" size={16} /> 重试
            </button>
          }
        />
      </main>
    )
  }

  if (items === null) {
    return (
      <main className="mx-auto flex w-full max-w-[960px] items-center gap-2 p-pad text-fg-muted" aria-busy="true">
        <Icon name="spinner" size={16} /> 正在加载研究画像…
      </main>
    )
  }

  const create = async (name: string): Promise<boolean> => {
    setCreating(true)
    setActionError(null)
    try {
      const p = await client.createProfile({ name })
      store.setState((s) => ({
        ...s,
        items: [p, ...(s.items ?? [])],
        activeId: s.activeId ?? p.id,
      }))
      setSelected(p.id)
      return true
    } catch (e) {
      setActionError(toApiError(e))
      return false
    } finally {
      setCreating(false)
    }
  }

  if (items.length === 0) {
    return <EmptyProfiles onCreate={create} creating={creating} error={actionError} enablePaperLibrary={enablePaperLibrary} />
  }

  const current = items.find((p) => p.id === selected) ?? items.find((p) => p.id === activeId) ?? items[0]

  const setActive = async () => {
    setActionError(null)
    try {
      const r = await client.setActiveProfile(current.id)
      store.setActiveLocal(r.active_profile_id)
    } catch (e) {
      setActionError(toApiError(e))
    }
  }

  const remove = async () => {
    setActionError(null)
    try {
      await client.deleteProfile(current.id)
      setSelected(null)
      await store.reload()
    } catch (e) {
      setActionError(toApiError(e))
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row" data-testid="profile-page">
      <ProfileSidebar
        items={items}
        activeId={activeId}
        selectedId={current.id}
        onSelect={(id) => {
          setActionError(null)
          setSelected(id)
        }}
        onCreate={create}
        creating={creating}
      />
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        {(actionError || loadError) && (
          <div className="mx-auto w-full max-w-[880px] px-pad pt-pad">
            <ProfileNotice error={(actionError ?? loadError)!} />
          </div>
        )}
        <ProfileEditor
          key={current.id}
          server={current}
          client={client}
          isActive={current.id === activeId}
          onServer={(p) => {
            setActionError(null)
            store.replace(p)
          }}
          onSetActive={setActive}
          onDelete={remove}
          enablePaperLibrary={enablePaperLibrary}
        />
      </main>
    </div>
  )
}

/** 空态：还没有任何档案 */
function EmptyProfiles({
  onCreate,
  creating,
  error,
  enablePaperLibrary = false,
}: {
  onCreate: (name: string) => Promise<boolean>
  creating: boolean
  error: ApiError | null
  enablePaperLibrary?: boolean
}) {
  const [name, setName] = useState('我的研究方向')
  const n = charCount(name)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (n >= 1 && n <= NAME_MAX) void onCreate(name.trim())
  }
  return (
    <main className="mx-auto flex w-full max-w-[640px] flex-1 flex-col justify-center gap-4 p-pad" data-testid="profile-empty">
      <div className="flex flex-col gap-1">
        <h1 className="xw-title">建立你的研究画像</h1>
        <p className="text-fg-muted">
          画像让精读导览多出“个人视角”：和你课题的相关度、阅读路线、可迁移的启发。原文实证部分不受画像影响。不建画像也能正常精读。
        </p>
      </div>
      <ul className="flex flex-col gap-1 text-fg">
        <li>· 手写两句话，或直接逐项填写</li>
        <li>· 上传你的论文、简历或开题报告，勾选提炼出的条目</li>
        {enablePaperLibrary && <li>· 只读关联本机 PaperLibrary，按已收藏论文聚合方向</li>}
      </ul>
      <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
        <label htmlFor="first-profile-name" className="sr-only">
          档案名
        </label>
        <input id="first-profile-name" className="xw-input min-w-0 flex-1" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="xw-btn xw-btn-primary" disabled={creating || n < 1 || n > NAME_MAX}>
          {creating && <Icon name="spinner" size={15} />}
          创建档案
        </button>
      </form>
      {error && <ProfileNotice error={error} />}
    </main>
  )
}
