/**
 * docs/spec/api-f2.md 与 api-v02.md §3.5 的运行时形状校验：返回问题列表（空数组 = 符合契约）。
 * HttpGuideClient 用它校验每个成功响应（不符时抛 INVALID_RESPONSE）；测试里用它校验 mock。
 */
import { has, int, isObj, oneOf, str, time, type Problems } from '../api/contract'

const PROVIDER_IDS = ['deepseek', 'qwen', 'kimi', 'custom', 'ollama']
const LANGS = ['zh', 'en']
const TEMPLATES = ['cs_ai', 'empirical_med_bio', 'theory']
import { MODEL_USES } from './types'

function bool(o: Record<string, unknown>, k: string, p: Problems, at: string) {
  if (has(o, k, p, at) && typeof o[k] !== 'boolean') p.push(`${at}.${k} 应为 boolean`)
}

function obj(o: Record<string, unknown>, k: string, p: Problems, at: string): Record<string, unknown> | null {
  if (!has(o, k, p, at)) return null
  if (!isObj(o[k])) {
    p.push(`${at}.${k} 应为对象`)
    return null
  }
  return o[k] as Record<string, unknown>
}

function arr(o: Record<string, unknown>, k: string, p: Problems, at: string): unknown[] | null {
  if (!has(o, k, p, at)) return null
  if (!Array.isArray(o[k])) {
    p.push(`${at}.${k} 应为数组`)
    return null
  }
  return o[k] as unknown[]
}

// ---------- 模型与设置 ----------

export function validateProviders(v: unknown): Problems {
  if (!isObj(v)) return ['{items} 应为对象']
  const p: Problems = []
  const items = arr(v, 'items', p, '')
  items?.forEach((it, i) => {
    const at = `items[${i}]`
    if (!isObj(it)) return void p.push(`${at} 应为对象`)
    oneOf(it, 'id', PROVIDER_IDS, p, at)
    str(it, 'name', p, at)
    bool(it, 'enabled', p, at)
    bool(it, 'requires_secret', p, at)
    arr(it, 'variants', p, at)?.forEach((va, j) => {
      const a = `${at}.variants[${j}]`
      if (!isObj(va)) return void p.push(`${a} 应为对象`)
      str(va, 'id', p, a)
      str(va, 'name', p, a)
      bool(va, 'enabled', p, a)
      bool(va, 'secret_set', p, a)
      bool(va, 'secret_write_enabled', p, a)
    })
    arr(it, 'models', p, at)?.forEach((m, j) => {
      const a = `${at}.models[${j}]`
      if (!isObj(m)) return void p.push(`${a} 应为对象`)
      str(m, 'id', p, a)
      str(m, 'name', p, a)
      bool(m, 'reasoning', p, a)
      bool(m, 'thinking_toggle', p, a)
      bool(m, 'json_object', p, a)
      int(m, 'context_window', p, a, true, 1)
    })
  })
  return p
}

export function validateProviderTest(v: unknown): Problems {
  if (!isObj(v)) return ['测通结果应为对象']
  const p: Problems = []
  str(v, 'provider', p, 'test')
  str(v, 'model', p, 'test')
  str(v, 'variant', p, 'test')
  if (has(v, 'latency_ms', p, 'test') && (typeof v.latency_ms !== 'number' || !(v.latency_ms >= 0))) p.push('test.latency_ms 应为 ≥0 的数')
  return p
}

export function validateSettings(v: unknown): Problems {
  if (!isObj(v)) return ['Settings 应为对象']
  const p: Problems = []
  const at = 'settings'
  oneOf(v, 'provider', PROVIDER_IDS, p, at)
  str(v, 'variant', p, at)
  str(v, 'model', p, at)
  oneOf(v, 'lang', LANGS, p, at)
  oneOf(v, 'bilingual', ['on_demand', 'pre_generate'], p, at)
  bool(v, 'collapse_math', p, at)
  bool(v, 'auto_generate', p, at)
  if (has(v, 'thinking_budget', p, at) && v.thinking_budget !== null) {
    const b = v.thinking_budget
    if (typeof b !== 'number' || !Number.isInteger(b) || b < 256 || b > 100000) p.push(`${at}.thinking_budget 应为 256–100000 的整数或 null`)
  }
  const ack = obj(v, 'egress_ack', p, at)
  if (ack) {
    for (const [key, entry] of Object.entries(ack)) {
      const a = `${at}.egress_ack.${key}`
      if (!isObj(entry)) {
        p.push(`${a} 应为对象`)
        continue
      }
      time(entry, 'acknowledged_at', p, a)
      const scopes = arr(entry, 'scopes', p, a)
      scopes?.forEach((sc, i) => {
        if (sc !== 'paper' && sc !== 'profile') p.push(`${a}.scopes[${i}]=${String(sc)} 不在 paper|profile`)
      })
    }
  }
  const mbu = obj(v, 'models_by_use', p, at)
  if (mbu) {
    const a = `${at}.models_by_use`
    for (const use of MODEL_USES) {
      if (!has(mbu, use, p, a) || mbu[use] === null) continue
      const c = mbu[use]
      if (!isObj(c)) {
        p.push(`${a}.${use} 应为 ModelChoice 或 null`)
        continue
      }
      oneOf(c, 'provider', PROVIDER_IDS, p, `${a}.${use}`)
      str(c, 'variant', p, `${a}.${use}`)
      str(c, 'model', p, `${a}.${use}`)
    }
  }
  return p
}

export function validateTemplateState(v: unknown): Problems {
  if (!isObj(v)) return ['TemplateState 应为对象']
  const p: Problems = []
  const at = 'template'
  for (const k of ['template', 'auto', 'override']) {
    if (has(v, k, p, at) && v[k] !== null && !TEMPLATES.includes(v[k] as string)) p.push(`${at}.${k}=${String(v[k])} 不在 ${TEMPLATES.join('|')} | null`)
  }
  if (has(v, 'confidence', p, at) && v.confidence !== null && (typeof v.confidence !== 'number' || v.confidence < 0 || v.confidence > 1)) {
    p.push(`${at}.confidence 应为 0–1 的数或 null`)
  }
  return p
}

// ---------- 任务 ----------

export function validateCancelAccepted(v: unknown): Problems {
  if (!isObj(v)) return ['取消响应应为对象']
  const p: Problems = []
  str(v, 'paper_id', p, 'cancel')
  str(v, 'task_id', p, 'cancel')
  return p
}

