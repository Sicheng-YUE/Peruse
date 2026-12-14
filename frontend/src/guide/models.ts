import type { Provider, ProviderId, Settings } from './types'

/** 一次生成所用的模型：provider + 区域 + 模型 (+ 思考开关，仅 thinking_toggle 模型有意义) */
export interface ModelChoice {
  provider: ProviderId
  variant: string
  model: string
  thinking?: boolean
}

export const choiceKey = (c: ModelChoice) => `${c.provider}|${c.variant}|${c.model}|${c.thinking === undefined ? 'd' : c.thinking ? 1 : 0}`

export function sameChoice(a: ModelChoice | null, b: ModelChoice | null): boolean {
  return !!a && !!b && choiceKey(a) === choiceKey(b)
}

export function choiceFromSettings(s: Settings): ModelChoice {
  return { provider: s.provider, variant: s.variant, model: s.model }
}

export function findModel(providers: Provider[], c: ModelChoice) {
  const p = providers.find((x) => x.id === c.provider)
  return { provider: p ?? null, variant: p?.variants.find((v) => v.id === c.variant) ?? null, model: p?.models.find((m) => m.id === c.model) ?? null }
}

export type ChoiceReadiness = 'ready' | 'no-secret' | 'disabled' | 'unknown'

/** 生成前检查：先判断缺密钥（含首次安装 enabled=false 但允许录入密钥的端点），再判断未部署启用 */
export function readiness(providers: Provider[] | null, c: ModelChoice | null): ChoiceReadiness {
  if (!providers || !c) return 'unknown'
  const { provider, variant, model } = findModel(providers, c)
  if (!provider || !variant || !model) return 'unknown'
  if (provider.requires_secret && !variant.secret_set && (variant.secret_write_enabled || (provider.enabled && variant.enabled))) {
    return 'no-secret'
  }
  if (!provider.enabled || !variant.enabled) return 'disabled'
  if (provider.requires_secret && !variant.secret_set) return 'no-secret'
  return 'ready'
}

/** 所有可选组合（已启用端点，或需密钥且允许在界面录入的端点），供模型切换与“换模型重试” */
export function allChoices(providers: Provider[]): { choice: ModelChoice; label: string; ready: boolean }[] {
  const out: { choice: ModelChoice; label: string; ready: boolean }[] = []
  for (const p of providers) {
    for (const v of p.variants) {
      const selectable = (p.enabled && v.enabled) || (p.requires_secret && v.secret_write_enabled)
      if (!selectable) continue
      for (const m of p.models) {
        const choice = { provider: p.id, variant: v.id, model: m.id }
        const region = p.variants.length > 1 ? ` · ${v.name}` : ''
        out.push({ choice, label: `${p.name}${region} · ${m.name}`, ready: readiness(providers, choice) === 'ready' })
      }
    }
  }
  return out
}

export function choiceLabel(providers: Provider[] | null, c: ModelChoice): string {
  if (!providers) return c.model
  const { provider, variant, model } = findModel(providers, c)
  if (!provider) return c.model
  const region = variant && provider.variants.length > 1 ? ` · ${variant.name}` : ''
  return `${provider.name}${region} · ${model?.name ?? c.model}`
}
