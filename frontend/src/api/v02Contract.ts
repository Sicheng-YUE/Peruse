/**
 * docs/spec/api-v02.md 的运行时形状校验：返回问题列表（空数组 = 符合契约）。
 * HttpApiClient 在运行时用它校验 v0.2 成功响应（不符时抛 INVALID_RESPONSE）。
 */
import { has, int, isObj, oneOf, str, time, validateApiError, validatePaper, type Problems } from './contract'

function bool(o: Record<string, unknown>, k: string, p: Problems, at: string) {
  if (!has(o, k, p, at)) return
  if (typeof o[k] !== 'boolean') p.push(`${at}.${k} 应为 boolean`)
}

function num(o: Record<string, unknown>, k: string, p: Problems, at: string, nullable = false, min?: number, max?: number) {
  if (!has(o, k, p, at)) return
  const v = o[k]
  if (v === null && nullable) return
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    p.push(`${at}.${k} 应为 number${nullable ? ' | null' : ''}`)
    return
  }
  if (min !== undefined && v < min) p.push(`${at}.${k} 应 ≥ ${min}`)
  if (max !== undefined && v > max) p.push(`${at}.${k} 应 ≤ ${max}`)
}

function arr(o: Record<string, unknown>, k: string, p: Problems, at: string): unknown[] | null {
  if (!has(o, k, p, at)) return null
  if (!Array.isArray(o[k])) {
    p.push(`${at}.${k} 应为数组`)
    return null
  }
  return o[k] as unknown[]
}

export function validateShelfInfo(v: unknown, at = 'Paper.shelf'): Problems {
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'cover_url', p, at, true)
  num(v, 'progress', p, at, false, 0, 1)
  if (has(v, 'last_opened_at', p, at) && v.last_opened_at !== null) {
    if (typeof v.last_opened_at !== 'string') p.push(`${at}.last_opened_at 应为 string | null`)
  }
  if (has(v, 'resume', p, at) && v.resume !== null) {
    if (!isObj(v.resume)) {
      p.push(`${at}.resume 应为对象或 null`)
    } else {
      oneOf(v.resume, 'view', ['panorama', 'deepread'], p, `${at}.resume`)
      str(v.resume, 'block_id', p, `${at}.resume`, true)
      int(v.resume, 'page', p, `${at}.resume`, true, 1)
    }
  }
  int(v, 'cards_ready', p, at, false, 0)
  int(v, 'cards_total', p, at, false, 0)
  return p
}

export function validatePaperV2(v: unknown, requireV02Fields = false): Problems {
  const p = validatePaper(v)
  if (!isObj(v)) return p
  if (requireV02Fields || 'viewer_ready' in v || 'shelf' in v) {
    bool(v, 'viewer_ready', p, 'Paper')
    if (has(v, 'shelf', p, 'Paper')) {
      p.push(...validateShelfInfo(v.shelf, 'Paper.shelf'))
    }
  }
  return p
}

export function validatePaperV2List(v: unknown): Problems {
  if (!isObj(v) || !Array.isArray(v.items)) return ['{items} 应为 Paper 数组']
  return v.items.flatMap((item, i) => validatePaperV2(item, false).map((m) => `items[${i}]: ${m}`))
}

export function validateStructure(v: unknown): Problems {
  const at = 'Structure'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'paper_id', p, at)
  str(v, 'doc_version', p, at)
  int(v, 'structure_schema', p, at, false, 1)
  str(v, 'hero_figure_id', p, at, true)
  int(v, 'readable_block_count', p, at, false, 0)

  const figures = arr(v, 'figures', p, at)
  figures?.forEach((f, i) => {
    if (!isObj(f)) p.push(`${at}.figures[${i}] 应为对象`)
    else str(f, 'figure_id', p, `${at}.figures[${i}]`)
  })

  const tables = arr(v, 'tables', p, at)
  tables?.forEach((t, i) => {
    if (!isObj(t)) p.push(`${at}.tables[${i}] 应为对象`)
    else {
      str(t, 'table_id', p, `${at}.tables[${i}]`)
      str(t, 'block_id', p, `${at}.tables[${i}]`)
    }
  })

  const equations = arr(v, 'equations', p, at)
  equations?.forEach((eq, i) => {
    if (!isObj(eq)) p.push(`${at}.equations[${i}] 应为对象`)
    else str(eq, 'equation_id', p, `${at}.equations[${i}]`)
  })

  const symbols = arr(v, 'symbol_candidates', p, at)
  symbols?.forEach((s, i) => {
    if (!isObj(s)) p.push(`${at}.symbol_candidates[${i}] 应为对象`)
    else {
      str(s, 'symbol_id', p, `${at}.symbol_candidates[${i}]`)
      str(s, 'latex', p, `${at}.symbol_candidates[${i}]`)
    }
  })

  const sections = arr(v, 'sections', p, at)
  sections?.forEach((s, i) => {
    if (!isObj(s)) p.push(`${at}.sections[${i}] 应为对象`)
    else {
      str(s, 'section_id', p, `${at}.sections[${i}]`)
      str(s, 'title', p, `${at}.sections[${i}]`)
      int(s, 'level', p, `${at}.sections[${i}]`, false, 1)
    }
  })

  return p
}

const CARD_STATES = ['missing', 'queued', 'running', 'ready', 'stale', 'failed', 'unavailable']

export function validateCardsView(v: unknown): Problems {
  const at = 'CardsView'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'paper_id', p, at)
  str(v, 'doc_version', p, at)
  oneOf(v, 'perspective', ['profile', 'generic'], p, at)
  bool(v, 'auto_generate', p, at)
  if (has(v, 'cards', p, at)) {
    if (!isObj(v.cards)) {
      p.push(`${at}.cards 应为对象`)
    } else {
      for (const [key, state] of Object.entries(v.cards)) {
        const cat = `${at}.cards[${key}]`
        if (!isObj(state)) {
          p.push(`${cat} 应为 CardState 对象`)
          continue
        }
        str(state, 'key', p, cat)
        oneOf(state, 'state', CARD_STATES, p, cat)
        str(state, 'task_id', p, cat, true)
        if (has(state, 'error', p, cat) && state.error !== null) {
          p.push(...validateApiError(state.error, `${cat}.error`))
        }
        if (has(state, 'result', p, cat) && state.result !== null && !isObj(state.result)) {
          p.push(`${cat}.result 应为对象或 null`)
        }
      }
    }
  }
  return p
}

export function validateCardsAcceptedOrView(v: unknown): Problems {
  if (!isObj(v)) return ['CreateCards 响应应为对象']
  if ('cards' in v && Array.isArray(v.cards)) {
    const p: Problems = []
    str(v, 'paper_id', p, 'CardsAccepted')
    str(v, 'task_id', p, 'CardsAccepted')
    if (v.cards.some((c) => typeof c !== 'string')) p.push('CardsAccepted.cards 应为 CardKey[]')
    return p
  }
  return validateCardsView(v)
}

export function validateReadingState(v: unknown): Problems {
  const at = 'ReadingState'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  str(v, 'paper_id', p, at)
  str(v, 'doc_version', p, at, true)
  oneOf(v, 'view', ['panorama', 'deepread'], p, at)
  oneOf(v, 'left_mode', ['text', 'pdf'], p, at)
  if (has(v, 'anchor', p, at) && v.anchor !== null) {
    if (!isObj(v.anchor)) p.push(`${at}.anchor 应为对象或 null`)
    else {
      str(v.anchor, 'block_id', p, `${at}.anchor`, true)
      int(v.anchor, 'page', p, `${at}.anchor`, true, 1)
      num(v.anchor, 'offset', p, `${at}.anchor`, false, 0, 1)
    }
  }
  if (has(v, 'pdf', p, at) && v.pdf !== null) {
    if (!isObj(v.pdf)) p.push(`${at}.pdf 应为对象或 null`)
    else {
      int(v.pdf, 'page', p, `${at}.pdf`, false, 1)
      num(v.pdf, 'zoom', p, `${at}.pdf`, false, 0.1)
    }
  }
  num(v, 'progress', p, at, false, 0, 1)
  int(v, 'max_block_index', p, at, false, 0)
  if (has(v, 'last_opened_at', p, at) && v.last_opened_at !== null && typeof v.last_opened_at !== 'string') {
    p.push(`${at}.last_opened_at 应为 string | null`)
  }
  time(v, 'updated_at', p, at)
  return p
}

function validateEgressDestination(dest: unknown, p: Problems, at: string) {
  if (dest === null) return
  if (!isObj(dest)) {
    p.push(`${at} 应为对象或 null`)
    return
  }
  str(dest, 'provider', p, at)
  str(dest, 'variant', p, at)
  str(dest, 'provider_name', p, at)
  str(dest, 'region_label', p, at)
  bool(dest, 'local', p, at)
}

export function validateEgressPlan(v: unknown): Problems {
  const at = 'EgressPlan'
  if (!isObj(v)) return [`${at} 应为对象`]
  const p: Problems = []
  if (has(v, 'destination', p, at)) {
    validateEgressDestination(v.destination, p, `${at}.destination`)
  }
  str(v, 'model', p, at, true)
  bool(v, 'thinking', p, at)
  bool(v, 'will_hit_cache', p, at)
  bool(v, 'acknowledged', p, at)
  arr(v, 'sends', p, at)
  const never = arr(v, 'never_sends', p, at)
  if (never && never.some((x) => typeof x !== 'string')) p.push(`${at}.never_sends 应为 string[]`)
  if (v.also !== undefined) {
    if (!Array.isArray(v.also)) {
      p.push(`${at}.also 应为数组`)
    } else {
      v.also.forEach((entry, i) => {
        const sub = `${at}.also[${i}]`
        if (!isObj(entry)) {
          p.push(`${sub} 应为对象`)
          return
        }
        if (has(entry, 'destination', p, sub)) {
          validateEgressDestination(entry.destination, p, `${sub}.destination`)
        }
        str(entry, 'model', p, sub, true)
        bool(entry, 'thinking', p, sub)
        bool(entry, 'acknowledged', p, sub)
        arr(entry, 'sends', p, sub)
      })
    }
  }
  return p
}

const EGRESS_LOG_USES = ['cards', 'relevance', 'selection_qa', 'profile_extract', 'guide', 'connectivity_test']

export function validateEgressLogList(v: unknown): Problems {
  if (!isObj(v) || !Array.isArray(v.items)) return ['{items} 应为 EgressLogItem 数组']
  const p: Problems = []
  v.items.forEach((item, i) => {
    const at = `items[${i}]`
    if (!isObj(item)) {
      p.push(`${at} 应为对象`)
      return
    }
    str(item, 'at', p, at)
    if (item.paper_id !== null && typeof item.paper_id !== 'string') p.push(`${at}.paper_id 应为字符串或 null`)
    oneOf(item, 'use', EGRESS_LOG_USES, p, at)
    if (item.card !== null && item.card !== undefined && typeof item.card !== 'string') p.push(`${at}.card 应为字符串或 null`)
    str(item, 'provider', p, at)
    str(item, 'model', p, at)
    if (item.thinking !== undefined && typeof item.thinking !== 'boolean') p.push(`${at}.thinking 应为布尔值`)
    for (const key of ['input_tokens', 'cache_hit_tokens', 'output_tokens'] as const) {
      const v = item[key]
      if (v !== null && v !== undefined && !(typeof v === 'number' && Number.isInteger(v) && v >= 0)) {
        p.push(`${at}.${key} 应为非负整数或 null`)
      }
    }
    oneOf(item, 'outcome', ['succeeded', 'failed'], p, at)
  })
  return p
}

export const CARD_SSE_EVENT_TYPES = [
  'progress',
  'card_started',
  'thinking',
  'card_chunk',
  'card_done',
  'card_error',
  'card_slow',
  'done',
  'error',
] as const

const CARD_PROGRESS_PHASES = ['queued', 'prefix', 'generate', 'validate', 'save']

export function validateCardEvent(type: string, data: unknown, taskId?: string): Problems {
  const at = `CardSSE ${type}`
  if (!(CARD_SSE_EVENT_TYPES as readonly string[]).includes(type)) return [`${at} 不是已知事件`]
  if (!isObj(data)) return [`${at} 的 data 应为对象`]
  const p: Problems = []
  str(data, 'task_id', p, at)
  str(data, 'paper_id', p, at)
  if (taskId !== undefined && typeof data.task_id === 'string' && data.task_id !== taskId) {
    p.push(`${at}.task_id 与订阅的任务不一致`)
  }
  switch (type) {
    case 'progress':
      oneOf(data, 'status', ['queued', 'running'], p, at)
      if (has(data, 'progress', p, at)) {
        if (!isObj(data.progress)) p.push(`${at}.progress 应为对象`)
        else {
          oneOf(data.progress, 'phase', CARD_PROGRESS_PHASES, p, `${at}.progress`)
          str(data.progress, 'message', p, `${at}.progress`)
        }
      }
      break
    case 'card_started':
    case 'card_done':
      str(data, 'card', p, at)
      break
    case 'thinking':
      str(data, 'card', p, at)
      str(data, 'delta', p, at)
      break
    case 'card_chunk':
      str(data, 'card', p, at)
      str(data, 'section', p, at)
      has(data, 'value', p, at)
      break
    case 'card_error':
      str(data, 'card', p, at)
      if (has(data, 'error', p, at)) p.push(...validateApiError(data.error, `${at}.error`))
      break
    case 'card_slow':
      str(data, 'card', p, at)
      num(data, 'elapsed_ms', p, at, false, 0)
      break
    case 'done':
      oneOf(data, 'status', ['succeeded'], p, at)
      break
    case 'error':
      oneOf(data, 'status', ['failed'], p, at)
      if (has(data, 'error', p, at)) p.push(...validateApiError(data.error, `${at}.error`))
      break
  }
  return p
}
