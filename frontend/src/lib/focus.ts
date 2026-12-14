import { useEffect, type RefObject } from 'react'

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

/** 容器内可通过 Tab 到达的元素（按 DOM 顺序） */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hidden && el.tabIndex >= 0)
}

/** 当前生效的焦点约束，按打开顺序；只有最后一个（最上层）处理 Tab */
const trapStack: symbol[] = []

/**
 * 抽屉焦点约束：active 时 Tab / Shift+Tab 在容器内循环，焦点不会跑到抽屉后面的页面；
 * 焦点已在容器外（例如点了遮罩以外的地方）时，下一次 Tab 回到容器内。
 * 多个抽屉同时打开时只有最上层（最后打开的）生效，关掉它后下层恢复（复核必须改 8）。
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    if (!active) return
    const id = Symbol('focus-trap')
    trapStack.push(id)
    const onKey = (e: KeyboardEvent) => {
      const root = ref.current
      if (e.key !== 'Tab' || !root || trapStack[trapStack.length - 1] !== id) return
      const items = tabbables(root)
      if (items.length === 0) {
        e.preventDefault()
        root.focus({ preventScroll: true })
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const cur = document.activeElement
      const inside = cur instanceof Node && root.contains(cur)
      if (e.shiftKey && (!inside || cur === first || cur === root)) {
        e.preventDefault()
        last.focus({ preventScroll: true })
      } else if (!e.shiftKey && (!inside || cur === last)) {
        e.preventDefault()
        first.focus({ preventScroll: true })
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const i = trapStack.indexOf(id)
      if (i >= 0) trapStack.splice(i, 1)
    }
  }, [ref, active])
}

/**
 * 列表方向键导航：在 items 之间按 ↑/↓（或 ←/→）、Home/End 移动，首尾循环。
 * index 为 -1 表示焦点不在列表里：↓ 到第一个、↑ 到最后一个。返回要聚焦的下标；不是导航键时返回 null。
 */
export function arrowTarget(key: string, index: number, count: number, axis: 'vertical' | 'horizontal' | 'both'): number | null {
  if (count === 0) return null
  const prev = axis === 'vertical' ? ['ArrowUp'] : axis === 'horizontal' ? ['ArrowLeft'] : ['ArrowUp', 'ArrowLeft']
  const next = axis === 'vertical' ? ['ArrowDown'] : axis === 'horizontal' ? ['ArrowRight'] : ['ArrowDown', 'ArrowRight']
  if (prev.includes(key)) return index < 0 ? count - 1 : (index - 1 + count) % count
  if (next.includes(key)) return index < 0 ? 0 : (index + 1) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return null
}

/**
 * 抽屉 / 浮层打开期间保护页面窗口滚动位置（390px 窄屏上整页是窗口滚动）：
 * 打开时记下 scrollY，关闭（或卸载）时若位置被焦点移动等副作用改变则恢复。
 * 与 `focus({ preventScroll: true })` 配合使用；浮层本身用 `overscroll-behavior: contain` 阻断滚动链。
 */
export function useRestoreWindowScroll(active: boolean): void {
  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    const x = window.scrollX
    const y = window.scrollY
    return () => {
      if (typeof window.scrollTo !== 'function') return
      if (window.scrollY !== y || window.scrollX !== x) window.scrollTo({ left: x, top: y, behavior: 'auto' })
    }
  }, [active])
}
