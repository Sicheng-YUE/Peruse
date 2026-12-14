import { describe, expect, it } from 'vitest'
import { parseRoute, routeHref } from '../lib/route'

describe('研究画像路由', () => {
  it('#/profile ⇄ { name: profile }，其他路由不受影响', () => {
    expect(parseRoute('#/profile')).toEqual({ name: 'profile' })
    expect(parseRoute('#/profile/')).toEqual({ name: 'profile' })
    expect(parseRoute('#/profiles')).toEqual({ name: 'library' })
    expect(routeHref({ name: 'profile' })).toBe('#/profile')
    expect(parseRoute('#/paper/p1')).toEqual({ name: 'reader', paperId: 'p1' })
  })
})
