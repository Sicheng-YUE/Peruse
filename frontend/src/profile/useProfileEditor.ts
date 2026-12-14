import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError, isApiRequestError, toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import { toEditable } from './fields'
import { LIST_FIELDS, SINGLE_FIELDS, type ProfileClient, type ResearchProfile, type UpdateProfile } from './types'

/** 一次编辑 = 对画像的纯函数变换；保存时套在最新的服务端版本上 */
export type ProfileOp = (p: ResearchProfile) => ResearchProfile

export type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; at: number } | { kind: 'error'; error: ApiError; hint?: string }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** 只提交变化的字段（契约：PATCH 仅更新提交的字段，列表整体替换） */
export function diffPatch(base: ResearchProfile, next: ResearchProfile): Omit<UpdateProfile, 'revision'> | null {
  const patch: Omit<UpdateProfile, 'revision'> = {}
  if (base.name !== next.name) patch.name = next.name
  if (!same(base.hidden_sources, next.hidden_sources)) patch.hidden_sources = next.hidden_sources
  for (const f of SINGLE_FIELDS) {
    if (!same(base[f], next[f])) {
      const it = next[f]
      patch[f] = it ? toEditable(it) : null
    }
  }
  for (const f of LIST_FIELDS) if (!same(base[f], next[f])) patch[f] = next[f].map(toEditable)
  return Object.keys(patch).length > 0 ? patch : null
}

/**
 * 编辑队列：界面立即显示本地结果；PATCH 按顺序一个个发（每次带上一响应的修订号）。
 * 任一失败时丢弃尚未保存的编辑并回到服务端版本；修订冲突时重新读取档案。
 */
export function useProfileEditor(server: ResearchProfile, client: ProfileClient, onServer: (p: ResearchProfile) => void) {
  const [pending, setPending] = useState<ProfileOp[]>([])
  const [save, setSave] = useState<SaveState>({ kind: 'idle' })
  const queue = useRef<ProfileOp[]>([])
  const serverRef = useRef(server)
  const running = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    // 外部更新（合入候选、切换档案后重新读取）只在队列空闲时采用，避免覆盖正在保存的版本
    if (!running.current) serverRef.current = server
  }, [server])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const pump = useCallback(async () => {
    if (running.current) return
    running.current = true
    setSave({ kind: 'saving' })
    try {
      while (queue.current.length > 0) {
        const base = serverRef.current
        const next = queue.current[0](base)
        const patch = diffPatch(base, next)
        if (patch) {
          const res = await client.updateProfile(base.id, { ...patch, revision: base.revision })
          serverRef.current = res
          if (alive.current) onServer(res)
        }
        queue.current.shift()
        if (alive.current) setPending([...queue.current])
      }
      if (alive.current) setSave({ kind: 'saved', at: Date.now() })
    } catch (e) {
      queue.current = []
      if (!alive.current || isAbortError(e)) return
      setPending([])
      const err = toApiError(e)
      if (isApiRequestError(e) && e.code === 'PROFILE_REVISION_CONFLICT') {
        try {
          const fresh = await client.getProfile(serverRef.current.id)
          serverRef.current = fresh
          if (alive.current) {
            onServer(fresh)
            setSave({ kind: 'error', error: err })
          }
        } catch {
          if (alive.current) setSave({ kind: 'error', error: err, hint: '尝试重新读取最新版本失败，请刷新页面后再试。' })
        }
      } else {
        setSave({ kind: 'error', error: err })
      }
    } finally {
      running.current = false
    }
  }, [client, onServer])

  const apply = useCallback(
    (op: ProfileOp) => {
      queue.current.push(op)
      setPending([...queue.current])
      void pump()
    },
    [pump],
  )

  const clearError = useCallback(() => {
    setSave((s) => (s.kind === 'error' ? { kind: 'idle' } : s))
  }, [])

  const display = pending.reduce((p, op) => op(p), server)
  const busy = pending.length > 0 || save.kind === 'saving'
  return { profile: display, apply, save, busy, clearError }
}
