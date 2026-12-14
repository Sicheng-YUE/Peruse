import { safeGetJson, safeSetJson } from '../lib/storage'

export type Appearance = 'system' | 'light' | 'dark'
export type ResolvedMode = 'light' | 'dark'

export interface ThemePrefs {
  appearance: Appearance
}

export const THEME_STORAGE_KEY = 'xunwen.theme.v2'
export const LEGACY_THEME_STORAGE_KEY = 'xunwen.theme.v1'

/** 规格 §5.1：单套视觉，默认跟随系统亮暗 */
export const DEFAULT_THEME: ThemePrefs = { appearance: 'system' }

export const APPEARANCE_LABELS: Record<Appearance, string> = {
  system: '跟随系统',
  light: '亮色',
  dark: '暗色',
}

export function sanitizePrefs(v: unknown): ThemePrefs {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof ThemePrefs, unknown>>
  const appearance: Appearance =
    o.appearance === 'system' || o.appearance === 'light' || o.appearance === 'dark' ? o.appearance : DEFAULT_THEME.appearance
  return { appearance }
}

export function loadThemePrefs(): ThemePrefs {
  const v2 = safeGetJson<unknown>(THEME_STORAGE_KEY, null)
  if (v2 !== null) return sanitizePrefs(v2)
  const v1 = safeGetJson<unknown>(LEGACY_THEME_STORAGE_KEY, null)
  if (v1 !== null) {
    const migrated = sanitizePrefs(v1)
    saveThemePrefs(migrated)
    return migrated
  }
  return DEFAULT_THEME
}

export function saveThemePrefs(prefs: ThemePrefs): boolean {
  return safeSetJson(THEME_STORAGE_KEY, prefs)
}

const DARK_QUERY = '(prefers-color-scheme: dark)'

export function systemPrefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches
  } catch {
    return false
  }
}

export function resolveMode(appearance: Appearance, prefersDark: boolean): ResolvedMode {
  if (appearance === 'system') return prefersDark ? 'dark' : 'light'
  return appearance
}

/** 把亮暗写到 <html data-theme>，CSS 变量 Token 据此切换 */
export function applyTheme(root: HTMLElement, mode: ResolvedMode): void {
  root.removeAttribute('data-style')
  root.dataset.theme = mode
  root.style.colorScheme = mode
}

/** 订阅系统亮暗变化，返回取消函数 */
export function watchSystemDark(cb: (dark: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  let mql: MediaQueryList
  try {
    mql = window.matchMedia(DARK_QUERY)
  } catch {
    return () => {}
  }
  const handler = (e: MediaQueryListEvent) => cb(e.matches)
  mql.addEventListener('change', handler)
  return () => mql.removeEventListener('change', handler)
}
