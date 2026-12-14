import { createContext, useContext } from 'react'
import type { Appearance, ResolvedMode, ThemePrefs } from './theme'

export interface ThemeTransitionOrigin {
  clientX: number
  clientY: number
}

export interface ThemeContextValue {
  prefs: ThemePrefs
  mode: ResolvedMode
  setAppearance: (appearance: Appearance) => void
  toggleMode: (origin?: ThemeTransitionOrigin) => void
}

export const ThemeContext = createContext<ThemeContextValue | null>(null)

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme 必须在 <ThemeProvider> 内使用')
  return ctx
}
