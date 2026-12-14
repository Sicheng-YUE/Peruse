import { createContext, useContext } from 'react'

export interface ChromeContextValue {
  openSettings: () => void
  mockMode: boolean
}

export const ChromeContext = createContext<ChromeContextValue>({ openSettings: () => {}, mockMode: false })

export const useChrome = () => useContext(ChromeContext)
