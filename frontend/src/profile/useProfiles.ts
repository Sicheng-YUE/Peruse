import { useCallback, useEffect, useState } from 'react'
import { toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import { useRequestGuard } from '../lib/useRequestGuard'
import type { ProfileClient, ResearchProfile } from './types'

export interface ProfilesState {
  items: ResearchProfile[] | null
  activeId: string | null
  loadError: ApiError | null
}

/** 档案列表与当前档案；页面和论文库状态条各自持有一份 */
export function useProfiles(client: ProfileClient | null) {
  const [state, setState] = useState<ProfilesState>({ items: null, activeId: null, loadError: null })
  const guard = useRequestGuard()

  const reload = useCallback(async () => {
    if (!client) return
    const ticket = guard.begin('list')
    try {
      const res = await client.listProfiles({ signal: guard.signal('list') })
      if (!guard.isCurrent('list', ticket)) return
      setState({ items: res.items, activeId: res.active_profile_id, loadError: null })
    } catch (e) {
      if (guard.isCurrent('list', ticket)) setState((s) => ({ ...s, loadError: toApiError(e) }))
    }
  }, [client, guard])

  useEffect(() => {
    // 首次加载；setState 发生在 await 之后
    void reload()
  }, [reload])

  const replace = useCallback((p: ResearchProfile) => {
    setState((s) => ({ ...s, items: s.items?.map((x) => (x.id === p.id ? p : x)) ?? null }))
  }, [])

  const setActiveLocal = useCallback((id: string | null) => setState((s) => ({ ...s, activeId: id })), [])

  return { ...state, reload, replace, setActiveLocal, setState, isAlive: guard.isAlive }
}
