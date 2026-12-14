/**
 * docs/spec/api-f4.md 的运行时形状校验：返回问题列表（空数组 = 符合契约）。
 * HttpProfileClient 用它校验每个成功响应；测试用它发现 mock 与契约的偏离。
 */
import { LIST_FIELDS, PROFILE_FIELDS, PROFILE_SOURCES, SINGLE_FIELDS } from './types'

type Problems = string[]
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const ACTIONS = ['add', 'replace', 'skip']
const REASONS = ['duplicate', 'protected']
const CHANNELS = ['text', 'document', 'paperlibrary']
const EVIDENCE_SOURCE_KINDS = ['paper', 'tag']
const MAX_EVIDENCE_SOURCES = 10

function str(o: Record<string, unknown>, k: string, p: Problems, at: string, nullable = false) {
  const v = o[k]
  if (v === undefined) p.push(`${at}.${k} 缺失`)
  else if (v === null && nullable) return
  else if (typeof v !== 'string') p.push(`${at}.${k} 应为 string${nullable ? ' | null' : ''}`)
}

function bool(o: Record<string, unknown>, k: string, p: Problems, at: string) {
  if (typeof o[k] !== 'boolean') p.push(`${at}.${k} 应为 boolean`)
}

function int(o: Record<string, unknown>, k: string, p: Problems, at: string, min: number, nullable = false) {
  const v = o[k]
  if (v === null && nullable) return
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) p.push(`${at}.${k} 应为 ≥${min} 的整数${nullable ? ' | null' : ''}`)
}

function oneOf(o: Record<string, unknown>, k: string, values: readonly string[], p: Problems, at: string, nullable = false) {
  const v = o[k]
  if (v === null && nullable) return
  if (!values.includes(v as string)) p.push(`${at}.${k}=${String(v)} 不在 ${values.join('|')}`)
}

function time(o: Record<string, unknown>, k: string, p: Problems, at: string) {
  str(o, k, p, at)
  if (typeof o[k] === 'string' && !RFC3339.test(o[k] as string)) p.push(`${at}.${k} 不是 RFC 3339 时间`)
}

export function validateProfileItem(v: unknown, at: string): Problems {
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'id', p, at)
  str(v, 'value', p, at)
  oneOf(v, 'source', PROFILE_SOURCES, p, at)
  bool(v, 'pinned', p, at)
  bool(v, 'hidden', p, at)
  return p
}

export function validateProfile(v: unknown, at = 'ResearchProfile'): Problems {
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'id', p, at)
  str(v, 'name', p, at)
  for (const f of SINGLE_FIELDS) {
    if (v[f] === undefined) p.push(`${at}.${f} 缺失`)
    else if (v[f] !== null) p.push(...validateProfileItem(v[f], `${at}.${f}`))
  }
  for (const f of LIST_FIELDS) {
    const list = v[f]
    if (!Array.isArray(list)) p.push(`${at}.${f} 应为数组`)
    else list.forEach((it, i) => p.push(...validateProfileItem(it, `${at}.${f}[${i}]`)))
  }
  if (!Array.isArray(v.hidden_sources) || v.hidden_sources.some((s) => !PROFILE_SOURCES.includes(s as never))) {
    p.push(`${at}.hidden_sources 应为来源数组`)
  }
  int(v, 'revision', p, at, 1)
  time(v, 'created_at', p, at)
  time(v, 'updated_at', p, at)
  return p
}

export function validateProfileList(v: unknown): Problems {
  if (!isObj(v) || !Array.isArray(v.items)) return ['ProfileList 应为 {items, active_profile_id}']
  const p = v.items.flatMap((it, i) => validateProfile(it, `items[${i}]`))
  str(v, 'active_profile_id', p, 'ProfileList', true)
  const id = v.active_profile_id
  if (typeof id === 'string' && !v.items.some((it) => isObj(it) && it.id === id)) p.push('ProfileList.active_profile_id 不在 items 中')
  return p
}

export function validateActive(v: unknown): Problems {
  if (!isObj(v)) return ['应为 {active_profile_id}']
  const p: Problems = []
  str(v, 'active_profile_id', p, 'Active', true)
  return p
}

export function validateCandidateBatch(v: unknown, at = 'CandidateBatch'): Problems {
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'id', p, at)
  str(v, 'profile_id', p, at)
  int(v, 'profile_revision', p, at, 1)
  oneOf(v, 'channel', CHANNELS, p, at)
  time(v, 'created_at', p, at)
  time(v, 'expires_at', p, at)
  str(v, 'notice', p, at, true)
  if (!Array.isArray(v.candidates)) p.push(`${at}.candidates 应为数组`)
  else
    v.candidates.forEach((c, i) => {
      const a = `${at}.candidates[${i}]`
      if (!isObj(c)) return p.push(`${a} 应为对象`)
      str(c, 'id', p, a)
      oneOf(c, 'field', PROFILE_FIELDS, p, a)
      str(c, 'value', p, a)
      oneOf(c, 'source', PROFILE_SOURCES, p, a)
      oneOf(c, 'action', ACTIONS, p, a)
      str(c, 'existing_item_id', p, a, true)
      oneOf(c, 'reason', REASONS, p, a, true)
      if (c.evidence !== null) {
        if (!isObj(c.evidence)) p.push(`${a}.evidence 应为对象或 null`)
        else {
          str(c.evidence, 'label', p, `${a}.evidence`)
          int(c.evidence, 'page', p, `${a}.evidence`, 1, true)
          if (c.evidence.count !== undefined) int(c.evidence, 'count', p, `${a}.evidence`, 1)
          if (c.evidence.sources !== undefined) {
            if (!Array.isArray(c.evidence.sources)) p.push(`${a}.evidence.sources 应为数组`)
            else {
              if (c.evidence.sources.length > MAX_EVIDENCE_SOURCES)
                p.push(`${a}.evidence.sources 最多 ${MAX_EVIDENCE_SOURCES} 条`)
              c.evidence.sources.forEach((s, j) => {
                const sa = `${a}.evidence.sources[${j}]`
                if (!isObj(s)) return p.push(`${sa} 应为对象`)
                oneOf(s, 'kind', EVIDENCE_SOURCE_KINDS, p, sa)
                str(s, 'label', p, sa)
              })
            }
          }
        }
      }
      if (c.action === 'replace' && c.existing_item_id === null) p.push(`${a} replace 应带 existing_item_id`)
      if (c.action === 'replace' && LIST_FIELDS.includes(c.field as never)) p.push(`${a} 列表候选只能 add 或 skip`)
    })
  return p
}
