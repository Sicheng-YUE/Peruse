import { createContext, useContext } from 'react'
import type { ApiError } from '../api/types'
import type { GuideClient, Provider, Settings, SettingsPatch } from './types'

export interface GuideConfigValue {
  client: GuideClient
  providers: Provider[] | null
  settings: Settings | null
  /** 读取 providers / settings 失败 */
  loadError: ApiError | null
  reload: () => Promise<void>
  /** 保存设置（PUT /api/settings），返回保存后的设置；失败时抛出 */
  saveSettings: (patch: SettingsPatch) => Promise<Settings>
}

/** null：未接入导览服务（例如 F1 的组件测试），精读室只显示章节 */
export const GuideConfigContext = createContext<GuideConfigValue | null>(null)

export function useGuideConfig(): GuideConfigValue | null {
  return useContext(GuideConfigContext)
}
