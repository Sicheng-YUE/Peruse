import { useMemo, useSyncExternalStore } from 'react'
import { profileHasUsableContent } from './present'
import type { ProfileClient } from './types'

/**
 * 当前画像状态的唯一数据源（App 持有一份）。
 * - name：当前画像名；null=无当前画像；undefined=尚未取到（调用方可回退到卡片里的画像名）。
 * - usable：与后端 active_snapshot/require_summary 同口径；false=空画像（等同无画像）；
 *   null=画像正在变更、等待重新同步（不能沿用旧值）；undefined=未知（无画像 API 或读取失败）。
 * - key：`id@revision`，画像切换或内容变更都会改变它，供依赖画像的卡片/发送计划作废重拉。
 */
export interface ActiveProfileStatus {
  name: string | null | undefined
  usable: boolean | null | undefined
  key: string | null | undefined
}

export const UNKNOWN_PROFILE_STATUS: ActiveProfileStatus = { name: undefined, usable: undefined, key: undefined }

/**
 * 包装 ProfileClient：所有改变画像的调用（激活/切换、保存、合并、新建、删除）开始时先把 usable
 * 作废为 null，结束后（无论成败）统一 listProfiles 重新派生状态。SettingsDrawer、画像页等只要经由
 * ProfileApiContext 拿到 `tracker.client`，就不需要各自回传「是否可用」。
 */
export class ActiveProfileTracker {
  readonly client: ProfileClient
  private status: ActiveProfileStatus = UNKNOWN_PROFILE_STATUS
  private listeners = new Set<() => void>()
  private seq = 0
  private inflight = 0
  private readonly base: ProfileClient

  constructor(base: ProfileClient) {
    this.base = base
    const track =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        this.inflight++
        this.seq++
        this.set({ ...this.status, usable: null })
        try {
          return await fn(...args)
        } finally {
          this.inflight--
          if (this.inflight === 0) void this.refresh()
        }
      }
    const overrides: Partial<Record<keyof ProfileClient, unknown>> = {
      createProfile: track(base.createProfile.bind(base)),
      updateProfile: track(base.updateProfile.bind(base)),
      deleteProfile: track(base.deleteProfile.bind(base)),
      setActiveProfile: track(base.setActiveProfile.bind(base)),
      merge: track(base.merge.bind(base)),
    }
    this.client = new Proxy(base, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof ProfileClient]
        const v: unknown = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
      },
    })
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  getSnapshot = () => this.status

  refresh = async () => {
    const ticket = ++this.seq
    try {
      const res = await this.base.listProfiles()
      if (ticket !== this.seq || this.inflight > 0) return
      const active = res.active_profile_id ? (res.items.find((p) => p.id === res.active_profile_id) ?? null) : null
      this.set({
        name: active ? active.name : null,
        usable: active ? profileHasUsableContent(active) : false,
        key: active ? `${active.id}@${active.revision}` : null,
      })
    } catch {
      if (ticket !== this.seq || this.inflight > 0) return
      // 读不到就回到「未知」，不保留可能已过期的判断
      this.set({ ...this.status, usable: undefined })
    }
  }

  private set(next: ActiveProfileStatus) {
    const cur = this.status
    if (cur.name === next.name && cur.usable === next.usable && cur.key === next.key) return
    this.status = next
    this.listeners.forEach((fn) => fn())
  }
}

const noopSubscribe = () => () => {}
const unknownSnapshot = () => UNKNOWN_PROFILE_STATUS
const noopRefresh = async () => {}

export function useActiveProfileStatus(base: ProfileClient | null) {
  const tracker = useMemo(() => (base ? new ActiveProfileTracker(base) : null), [base])
  const status = useSyncExternalStore(tracker?.subscribe ?? noopSubscribe, tracker?.getSnapshot ?? unknownSnapshot)
  return { client: tracker?.client ?? null, status, refresh: tracker?.refresh ?? noopRefresh }
}
