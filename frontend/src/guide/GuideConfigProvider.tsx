import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isAbortError, toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import { GuideConfigContext, type GuideConfigValue } from './context'
import type { GuideClient, Provider, Settings, SettingsPatch } from './types'

/** 模型能力表与设置的单一来源：设置抽屉与精读室共用，写入后两边同时刷新 */
export function GuideConfigProvider({ client, children }: { client: GuideClient | null; children: ReactNode }) {
  const [providers, setProviders] = useState<Provider[] | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const ctl = useRef<AbortController | null>(null)

  const reload = useCallback(async () => {
    if (!client) return
    ctl.current?.abort()
    const c = new AbortController()
    ctl.current = c
    try {
      const [p, s] = await Promise.all([client.listProviders({ signal: c.signal }), client.getSettings({ signal: c.signal })])
      if (c.signal.aborted) return
      setProviders(p.items)
      setSettings(s)
      setLoadError(null)
    } catch (e) {
      if (isAbortError(e) || c.signal.aborted) return
      setLoadError(toApiError(e))
    }
  }, [client])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload()
    return () => ctl.current?.abort()
  }, [reload])

  const saveSettings = useCallback(
    async (patch: SettingsPatch) => {
      if (!client) throw new Error('导览服务未接入')
      const s = await client.updateSettings(patch)
      setSettings(s)
      return s
    },
    [client],
  )

  const value = useMemo<GuideConfigValue | null>(
    () => (client ? { client, providers, settings, loadError, reload, saveSettings } : null),
    [client, providers, settings, loadError, reload, saveSettings],
  )
  return <GuideConfigContext.Provider value={value}>{children}</GuideConfigContext.Provider>
}
