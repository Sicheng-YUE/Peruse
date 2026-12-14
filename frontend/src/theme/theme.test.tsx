/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsDrawer } from '../components/SettingsDrawer'
import {
  applyTheme,
  DEFAULT_THEME,
  LEGACY_THEME_STORAGE_KEY,
  loadThemePrefs,
  resolveMode,
  sanitizePrefs,
  saveThemePrefs,
  THEME_STORAGE_KEY,
} from './theme'
import { ThemeProvider } from './ThemeProvider'

type Listener = (e: MediaQueryListEvent) => void

function mockMatchMedia(initialDark: boolean) {
  const listeners = new Set<Listener>()
  const mql = {
    matches: initialDark,
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_: string, l: Listener) => listeners.add(l),
    removeEventListener: (_: string, l: Listener) => listeners.delete(l),
  }
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => mql),
  )
  return {
    setDark(d: boolean) {
      mql.matches = d
      listeners.forEach((l) => l({ matches: d } as MediaQueryListEvent))
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  delete document.documentElement.dataset.style
  delete document.documentElement.dataset.theme
})

describe('主题偏好（v0.2 单套视觉，仅保留亮/暗/跟随系统）', () => {
  it('默认跟随系统', () => {
    expect(DEFAULT_THEME).toEqual({ appearance: 'system' })
    expect(loadThemePrefs()).toEqual(DEFAULT_THEME)
  })

  it('保存后可读回；脏数据回落默认；读到 v1 时只迁移 appearance', () => {
    saveThemePrefs({ appearance: 'dark' })
    expect(JSON.parse(localStorage.getItem(THEME_STORAGE_KEY)!)).toEqual({ appearance: 'dark' })
    expect(loadThemePrefs()).toEqual({ appearance: 'dark' })

    localStorage.setItem(THEME_STORAGE_KEY, '{not json')
    expect(loadThemePrefs()).toEqual(DEFAULT_THEME)
    expect(sanitizePrefs({ style: 'b', appearance: 'dark' })).toEqual({ appearance: 'dark' })

    localStorage.clear()
    localStorage.setItem(LEGACY_THEME_STORAGE_KEY, JSON.stringify({ style: 'b', appearance: 'light' }))
    expect(loadThemePrefs()).toEqual({ appearance: 'light' })
    expect(JSON.parse(localStorage.getItem(THEME_STORAGE_KEY)!)).toEqual({ appearance: 'light' })
  })

  it('localStorage 抛错时不崩溃', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded')
    })
    expect(loadThemePrefs()).toEqual(DEFAULT_THEME)
    expect(saveThemePrefs({ appearance: 'light' })).toBe(false)
  })

  it('resolveMode 与 applyTheme（不再设置 data-style）', () => {
    expect(resolveMode('system', true)).toBe('dark')
    expect(resolveMode('system', false)).toBe('light')
    expect(resolveMode('light', true)).toBe('light')
    const el = document.createElement('div')
    el.dataset.style = 'a'
    applyTheme(el, 'dark')
    expect(el.dataset.style).toBeUndefined()
    expect(el.dataset.theme).toBe('dark')
    expect(el.style.colorScheme).toBe('dark')
  })
})

describe('ThemeProvider + 设置抽屉', () => {
  const root = () => document.documentElement

  it('默认按系统亮暗套用，并随系统变化', () => {
    const mm = mockMatchMedia(true)
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    expect(root().dataset.style).toBeUndefined()
    expect(root().dataset.theme).toBe('dark')
    act(() => mm.setDark(false))
    expect(root().dataset.theme).toBe('light')
  })

  it('设置抽屉不再出现 A/B 风格切换；切换亮暗后持久化并跨挂载保持', async () => {
    mockMatchMedia(false)
    const user = userEvent.setup()
    const { unmount } = render(
      <ThemeProvider>
        <SettingsDrawer open onClose={() => {}} />
      </ThemeProvider>,
    )
    expect(screen.queryByText(/学术印本风/)).not.toBeInTheDocument()
    expect(screen.queryByText(/现代研究工作台风/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: '暗色' }))
    expect(root().dataset.theme).toBe('dark')
    expect(screen.getByRole('radio', { name: '暗色' })).toHaveAttribute('aria-checked', 'true')
    expect(JSON.parse(localStorage.getItem(THEME_STORAGE_KEY)!)).toEqual({ appearance: 'dark' })

    unmount()
    delete root().dataset.theme
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    expect(root().dataset.theme).toBe('dark')
  })

  it('显式亮色时不受系统暗色影响', async () => {
    const mm = mockMatchMedia(false)
    const user = userEvent.setup()
    render(
      <ThemeProvider>
        <SettingsDrawer open onClose={() => {}} />
      </ThemeProvider>,
    )
    await user.click(screen.getByRole('radio', { name: '亮色' }))
    act(() => mm.setDark(true))
    expect(root().dataset.theme).toBe('light')
    await user.click(screen.getByRole('radio', { name: '跟随系统' }))
    expect(root().dataset.theme).toBe('dark')
  })

  it('Esc 关闭设置抽屉', async () => {
    mockMatchMedia(false)
    const onClose = vi.fn()
    const user = userEvent.setup()
    render(
      <ThemeProvider>
        <SettingsDrawer open onClose={onClose} />
      </ThemeProvider>,
    )
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
  })

  it('设置抽屉焦点约束：Tab / Shift+Tab 在抽屉内循环', async () => {
    mockMatchMedia(false)
    const user = userEvent.setup()
    render(
      <ThemeProvider>
        <button type="button">页面上的按钮</button>
        <SettingsDrawer open onClose={() => {}} />
      </ThemeProvider>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveFocus()
    const outside = screen.getByRole('button', { name: '页面上的按钮' })
    for (let i = 0; i < 8; i++) {
      await user.tab()
      expect(dialog.contains(document.activeElement)).toBe(true)
      expect(outside).not.toHaveFocus()
    }
    const close = screen.getByRole('button', { name: '关闭设置' })
    close.focus()
    await user.tab({ shift: true })
    expect(dialog.contains(document.activeElement)).toBe(true)
  })
})

describe('首帧主题脚本（CSP 兼容）', () => {
  const root = () => document.documentElement
  const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

  it('index.html 没有内联脚本', () => {
    const html = read('index.html')
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      expect(m[1], m[0]).toMatch(/\bsrc=/)
      expect(m[2].trim()).toBe('')
    }
    expect(html).toContain('<script src="/theme-boot.js"></script>')
  })

  it('public/theme-boot.js 按已保存主题设置 data-theme，键名与 theme.ts 一致', () => {
    const js = read('public/theme-boot.js')
    expect(js).toContain(`'${THEME_STORAGE_KEY}'`)
    mockMatchMedia(false)
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ appearance: 'dark' }))
    new Function(js)()
    expect(root().dataset.style).toBeUndefined()
    expect(root().dataset.theme).toBe('dark')
    localStorage.setItem(THEME_STORAGE_KEY, 'not json')
    new Function(js)()
    expect(root().dataset.theme).toBe('light')
  })
})
