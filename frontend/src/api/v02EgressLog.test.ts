import { describe, expect, it } from 'vitest'
import { validateEgressLogList } from './v02Contract'
import type { EgressLogItem } from './v02Types'

describe('egress log contract', () => {
  it.each(['profile_extract', 'connectivity_test'] as const)('accepts a %s call without a paper', (use) => {
    const item: EgressLogItem = {
      at: '2026-12-12T00:00:00Z', paper_id: null, use, card: null,
      provider: 'ollama', variant: 'default', model: 'mock', thinking: false,
      input_tokens: 10, cache_hit_tokens: null, output_tokens: 2, outcome: 'succeeded',
    }
    expect(validateEgressLogList({ items: [item] })).toEqual([])
    expect(validateEgressLogList({ items: [{ ...item, paper_id: 7 }] })).not.toEqual([])
    const missing: Partial<EgressLogItem> = { ...item }
    delete missing.paper_id
    expect(validateEgressLogList({ items: [missing] })).not.toEqual([])
  })
})
