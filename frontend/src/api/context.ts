import { createContext, useContext } from 'react'
import type { ApiClient } from './types'

export const ApiContext = createContext<ApiClient | null>(null)

export function useApi(): ApiClient {
  const c = useContext(ApiContext)
  if (!c) throw new Error('useApi 必须在 ApiContext.Provider 内使用')
  return c
}
