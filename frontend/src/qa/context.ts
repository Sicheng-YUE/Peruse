import { createContext, useContext } from 'react'
import type { QaClient } from './types'

export const QaContext = createContext<QaClient | null>(null)

export function useQaClient(): QaClient | null {
  return useContext(QaContext)
}
