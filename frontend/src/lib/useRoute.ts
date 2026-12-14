import { useSyncExternalStore } from 'react'
import { perfIsPending, perfStart } from './perf'
import { parseRoute, routeHref, type Route } from './route'

function subscribe(cb: () => void) {
  window.addEventListener('hashchange', cb)
  return () => window.removeEventListener('hashchange', cb)
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => '')
  return parseRoute(hash)
}

export function navigate(route: Route): void {
  markNavigation(parseRoute(window.location.hash), route)
  window.location.hash = routeHref(route)
}

/** 性能打点的起点放在导航发起处（点击的那一刻），结束在 App 里视图渲染完成后 */
function markNavigation(cur: Route, next: Route): void {
  if (next.name !== 'reader') return
  if (cur.name !== 'reader' || cur.paperId !== next.paperId) {
    perfStart('first-readable', { detail: { view: next.view ?? 'default' } })
    return
  }
  const from = cur.view ?? 'panorama'
  const to = next.view ?? 'panorama'
  // 打开论文时的「恢复上次视图」重定向属于首个可读画面，不另算视图切换
  if (from !== to && !perfIsPending('first-readable')) perfStart('view-switch', { detail: { to, cache: 'warm' } })
}
