import { describe, expect, it } from 'vitest'
import { allChoices, choiceFromSettings, choiceKey, choiceLabel, readiness, sameChoice } from './models'
import type { Provider, Settings } from './types'

const PROVIDERS: Provider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    enabled: true,
    requires_secret: true,
    variants: [{ id: 'default', name: '官方端点', enabled: true, secret_set: true, secret_write_enabled: true }],
    models: [
      { id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: false, thinking_toggle: true, json_object: true, context_window: 128000 },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', reasoning: true, thinking_toggle: true, json_object: true, context_window: 128000 },
    ],
  },
  {
    id: 'qwen',
    name: 'Qwen',
    enabled: true,
    requires_secret: true,
    variants: [
      { id: 'cn-beijing', name: '北京', enabled: false, secret_set: false, secret_write_enabled: true },
      { id: 'intl-sg', name: '新加坡', enabled: false, secret_set: false, secret_write_enabled: false },
    ],
    models: [{ id: 'qwen-plus', name: 'Qwen Plus', reasoning: true, thinking_toggle: true, json_object: true, context_window: 128000 }],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    enabled: false,
    requires_secret: false,
    variants: [{ id: 'local', name: '本机', enabled: false, secret_set: false, secret_write_enabled: false }],
    models: [{ id: 'qwen2.5:7b', name: 'qwen2.5:7b', reasoning: false, thinking_toggle: false, json_object: true, context_window: 32000 }],
  },
]

const SETTINGS: Settings = {
  provider: 'deepseek',
  variant: 'default',
  model: 'deepseek-flash',
  lang: 'zh',
  bilingual: 'on_demand',
  collapse_math: true,
  models_by_use: {
    cards: { provider: 'deepseek', variant: 'default', model: 'deepseek-v4-pro' },
    relevance: { provider: 'deepseek', variant: 'default', model: 'removed-model' },
    selection_qa: null,
    profile_extract: null,
  },
  auto_generate: true,
  thinking_budget: null,
  egress_ack: {},
}

describe('guide/models', () => {
  it('choiceKey 与 sameChoice 区分 thinking 的三态（undefined / true / false）', () => {
    const a = { provider: 'deepseek' as const, variant: 'default', model: 'deepseek-flash' }
    const b = { ...a, thinking: false }
    const c = { ...a, thinking: true }
    expect(choiceKey(a)).not.toBe(choiceKey(b))
    expect(choiceKey(b)).not.toBe(choiceKey(c))
    expect(sameChoice(a, { ...a })).toBe(true)
    expect(sameChoice(a, b)).toBe(false)
    expect(sameChoice(null, a)).toBe(false)
  })

  it('readiness 正确区分 ready / no-secret（含首次安装 enabled=false 但可写密钥）/ disabled / unknown', () => {
    expect(readiness(null, choiceFromSettings(SETTINGS))).toBe('unknown')
    expect(readiness(PROVIDERS, { provider: 'deepseek', variant: 'default', model: 'deepseek-flash' })).toBe('ready')
    // 首次安装无密钥：真实后端返回 provider/variant enabled=false、secret_write_enabled=true → 应为 no-secret
    expect(readiness(PROVIDERS, { provider: 'qwen', variant: 'cn-beijing', model: 'qwen-plus' })).toBe('no-secret')
    const firstInstall: Provider[] = PROVIDERS.map((p) =>
      p.id === 'deepseek' ? { ...p, enabled: false, variants: p.variants.map((v) => ({ ...v, enabled: false, secret_set: false, secret_write_enabled: true })) } : p,
    )
    expect(readiness(firstInstall, { provider: 'deepseek', variant: 'default', model: 'deepseek-flash' })).toBe('no-secret')
    expect(allChoices(firstInstall).some((o) => o.choice.provider === 'deepseek' && !o.ready)).toBe(true)
    expect(readiness(PROVIDERS, { provider: 'qwen', variant: 'intl-sg', model: 'qwen-plus' })).toBe('disabled')
    expect(readiness(PROVIDERS, { provider: 'ollama', variant: 'local', model: 'qwen2.5:7b' })).toBe('disabled')
    expect(readiness(PROVIDERS, { provider: 'deepseek', variant: 'default', model: 'nope' })).toBe('unknown')
  })

  it('allChoices 只列启用端点的启用区域；多区域 provider 标签含区域名，单区域省略', () => {
    const list = allChoices(PROVIDERS)
    expect(list.map((x) => [x.label, x.ready])).toEqual([
      ['DeepSeek · DeepSeek Flash', true],
      ['DeepSeek · DeepSeek V4 Pro', true],
      ['Qwen · 北京 · Qwen Plus', false],
    ])
    expect(choiceLabel(PROVIDERS, { provider: 'deepseek', variant: 'default', model: 'deepseek-flash' })).toBe('DeepSeek · DeepSeek Flash')
    expect(choiceLabel(PROVIDERS, { provider: 'qwen', variant: 'cn-beijing', model: 'qwen-plus' })).toBe('Qwen · 北京 · Qwen Plus')
    expect(choiceLabel(null, { provider: 'deepseek', variant: 'default', model: 'deepseek-flash' })).toBe('deepseek-flash')
  })

})
