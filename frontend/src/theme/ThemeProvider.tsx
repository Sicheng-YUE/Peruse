import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { ThemeContext, type ThemeContextValue, type ThemeTransitionOrigin } from './context'
import {
  applyTheme,
  loadThemePrefs,
  resolveMode,
  saveThemePrefs,
  systemPrefersDark,
  watchSystemDark,
  type Appearance,
  type ThemePrefs,
} from './theme'

export function ThemeProvider({ children, root }: { children: ReactNode; root?: HTMLElement }) {
  const [prefs, setPrefs] = useState<ThemePrefs>(loadThemePrefs)
  const [prefersDark, setPrefersDark] = useState<boolean>(systemPrefersDark)

  useEffect(() => watchSystemDark(setPrefersDark), [])

  const mode = resolveMode(prefs.appearance, prefersDark)

  useLayoutEffect(() => {
    applyTheme(root ?? document.documentElement, mode)
  }, [root, mode])

  const setAppearance = useCallback((appearance: Appearance) => {
    setPrefs(() => {
      const next: ThemePrefs = { appearance }
      saveThemePrefs(next)
      return next
    })
  }, [])

  const toggleMode = useCallback(
    (origin?: ThemeTransitionOrigin) => {
      const nextAppearance: Appearance = mode === 'dark' ? 'light' : 'dark'
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches

      const doc = typeof document !== 'undefined' ? document : null
      if (!doc || typeof doc.startViewTransition !== 'function' || reducedMotion || root) {
        // Fallback smooth CSS crossfade class
        if (doc && !reducedMotion) {
          doc.documentElement.classList.add('xw-theme-fading')
          window.setTimeout(() => doc.documentElement.classList.remove('xw-theme-fading'), 420)
        }
        setAppearance(nextAppearance)
        return
      }

      const x = origin?.clientX ?? window.innerWidth - 72
      const y = origin?.clientY ?? 26
      const endRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
      )

      const transition = doc.startViewTransition(() => {
        flushSync(() => {
          setAppearance(nextAppearance)
        })
        applyTheme(doc.documentElement, nextAppearance)
      })

      void transition.ready
        .then(() => {
          doc.documentElement.animate(
            {
              clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`],
            },
            {
              duration: 540,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              pseudoElement: '::view-transition-new(root)',
            },
          )
        })
        .catch(() => {})
    },
    [mode, root, setAppearance],
  )

  const value = useMemo<ThemeContextValue>(
    () => ({
      prefs,
      mode,
      setAppearance,
      toggleMode,
    }),
    [prefs, mode, setAppearance, toggleMode],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}
