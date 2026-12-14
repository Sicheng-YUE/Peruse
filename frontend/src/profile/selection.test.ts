import { describe, expect, it } from 'vitest'
import { allAddSelection, defaultSelection } from './selection'
import type { Candidate, CandidateBatch } from './types'

function makeBatch(channel: CandidateBatch['channel'], candidates: Candidate[]): CandidateBatch {
  return {
    id: 'b-1',
    profile_id: 'p-1',
    profile_revision: 1,
    channel,
    created_at: '2026-12-10T00:00:00Z',
    expires_at: '2026-12-11T00:00:00Z',
    candidates,
    notice: null,
  }
}

function cand(id: string, overrides: Partial<Candidate> & { count?: number } = {}): Candidate {
  const { count, ...rest } = overrides
  return {
    id,
    field: 'interest_topics',
    value: id,
    source: 'paperlibrary',
    action: 'add',
    existing_item_id: null,
    reason: null,
    evidence: count !== undefined ? ({ label: `TAGS · ${count} 篇`, page: null, count } as Candidate['evidence']) : { label: 'meta.yaml', page: null },
    ...rest,
  }
}

describe('defaultSelection', () => {
  it('PaperLibrary 按出现次数降序只默认勾选前 5 条 add；replace 不默认勾，skip 跳过', () => {
    const batch = makeBatch('paperlibrary', [
      cand('c-low-1', { count: 2 }),
      cand('c-top-2', { count: 10 }),
      cand('c-replace', { field: 'persona_level', action: 'replace', existing_item_id: 'i-1', count: 99 }),
      cand('c-skip', { action: 'skip', reason: 'duplicate', existing_item_id: 'i-2', count: 88 }),
      cand('c-top-5', { count: 4 }),
      cand('c-top-1', { count: 15 }),
      cand('c-low-2', { count: 1 }),
      cand('c-top-3', { count: 8 }),
      cand('c-top-4', { count: 6 }),
    ])
    expect([...defaultSelection(batch)]).toEqual(['c-top-1', 'c-top-2', 'c-top-3', 'c-top-4', 'c-top-5'])
    expect(allAddSelection(batch).size).toBe(7)
  })

  it('非 PaperLibrary 渠道默认勾选全部 add（单值字段最多一项）', () => {
    const batch = makeBatch('text', [
      cand('c-1', { field: 'persona_level' }),
      cand('c-2', { field: 'persona_level' }),
      cand('c-3'),
      cand('c-4'),
      cand('c-5'),
      cand('c-6'),
      cand('c-7'),
      cand('c-8'),
    ])
    expect([...defaultSelection(batch)]).toEqual(['c-1', 'c-3', 'c-4', 'c-5', 'c-6', 'c-7', 'c-8'])
  })

  it('evidence 缺字段 / null / 非法 count 时安全回退到 label 计数或 0', () => {
    const batch = makeBatch('paperlibrary', [
      cand('c-null', { evidence: null }),
      cand('c-nan', { evidence: { label: 'TAGS · 20 篇', page: null, count: Number.NaN } }),
      cand('c-inf', { evidence: { label: 'meta.yaml', page: null, count: Number.POSITIVE_INFINITY } }),
      cand('c-neg', { evidence: { label: 'TAGS · 9 篇', page: null, count: -3 } }),
      cand('c-str', { evidence: { label: 'TAGS · 7 篇', page: null, count: '99' as unknown as number } }),
      cand('c-null-count', { evidence: { label: 'TAGS · 5 篇', page: null, count: null as unknown as number } }),
      cand('c-no-count', { evidence: { label: 'TAGS · 4 篇', page: null } }),
      cand('c-valid', { count: 12 }),
    ])
    expect([...defaultSelection(batch)]).toEqual(['c-nan', 'c-valid', 'c-neg', 'c-str', 'c-null-count'])
  })
})
