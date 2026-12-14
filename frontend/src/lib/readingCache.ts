import type { ReadingStatePatch } from '../api/v02Types'

export interface CachedReadingPosition {
  view: 'panorama' | 'deepread'
  left_mode: 'text' | 'pdf'
  anchor: { block_id: string | null; page: number | null; offset: number } | null
  pdf: { page: number; zoom: number } | null
  scrollY: number
  max_block_index: number
  client_ts: number
}

const KEY_PREFIX = 'peruse.reading.v2.'

export function loadCachedReadingPosition(paperId: string): CachedReadingPosition | null {
  try {
    const raw = window.localStorage.getItem(`${KEY_PREFIX}${paperId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CachedReadingPosition>
    if (!parsed || typeof parsed !== 'object') return null
    return {
      view: parsed.view === 'deepread' ? 'deepread' : 'panorama',
      left_mode: parsed.left_mode === 'pdf' ? 'pdf' : 'text',
      anchor: parsed.anchor ?? null,
      pdf: parsed.pdf ?? null,
      scrollY: typeof parsed.scrollY === 'number' && Number.isFinite(parsed.scrollY) ? parsed.scrollY : 0,
      max_block_index: typeof parsed.max_block_index === 'number' ? parsed.max_block_index : 0,
      client_ts: typeof parsed.client_ts === 'number' ? parsed.client_ts : 0,
    }
  } catch {
    return null
  }
}

export function saveCachedReadingPosition(paperId: string, pos: CachedReadingPosition): void {
  try {
    window.localStorage.setItem(`${KEY_PREFIX}${paperId}`, JSON.stringify(pos))
  } catch {
    /* ignore storage quota / private mode */
  }
}

export function toReadingPatch(pos: CachedReadingPosition): ReadingStatePatch {
  return {
    view: pos.view,
    left_mode: pos.left_mode,
    anchor: pos.anchor,
    pdf: pos.pdf,
    max_block_index: pos.max_block_index,
    client_ts: pos.client_ts,
  }
}
