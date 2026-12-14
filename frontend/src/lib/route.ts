/**
 * Peruse v0.2 hash 路由（规格 §2）：
 *  - #/                                书架首页
 *  - #/paper/<id>                      论文默认视图（首次进全景）
 *  - #/paper/<id>/panorama             全景页（30 秒 / 5 分钟）
 *  - #/paper/<id>/read?b=<block_id>    精读页（1 小时）
 *  - #/profile                         研究画像
 *
 * 注：保留 `library` 与 `reader` 类型兼容，避免 v0.1 未清理的旧页面/测试编译报错。
 */
export type PaperSubView = 'panorama' | 'read'

export type Route =
  | { name: 'library' }
  | { name: 'reader'; paperId: string; view?: PaperSubView; blockId?: string }
  | { name: 'profile' }

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, '')
  const qIdx = raw.indexOf('?')
  const path = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const query = qIdx >= 0 ? raw.slice(qIdx + 1) : ''

  if (/^\/profile\/?$/.test(path)) return { name: 'profile' }

  const m = /^\/paper\/([^/?#]+)(?:\/(panorama|read))?\/?$/.exec(path)
  if (m) {
    try {
      const paperId = decodeURIComponent(m[1])
      const view = m[2] as PaperSubView | undefined
      const params = new URLSearchParams(query)
      const b = params.get('b') || undefined
      const out: { name: 'reader'; paperId: string; view?: PaperSubView; blockId?: string } = {
        name: 'reader',
        paperId,
      }
      if (view) out.view = view
      if (b) out.blockId = b
      return out
    } catch {
      return { name: 'library' }
    }
  }
  return { name: 'library' }
}

export function routeHref(route: Route): string {
  if (route.name === 'profile') return '#/profile'
  if (route.name === 'reader') {
    const base = `#/paper/${encodeURIComponent(route.paperId)}`
    const withView = route.view ? `${base}/${route.view}` : base
    if (route.blockId) {
      return `${withView}?b=${encodeURIComponent(route.blockId)}`
    }
    return withView
  }
  return '#/'
}
