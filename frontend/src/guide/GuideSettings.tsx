import { useEffect, useId, useState } from 'react'
import { presentError, toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import { ErrorNotice } from '../components/ErrorNotice'
import { Icon } from '../components/Icon'
import { Segment } from '../components/Segment'
import type { GuideConfigValue } from './context'
import { allChoices, choiceKey, findModel } from './models'
import type { ContractModelChoice, ModelUse, Provider, ProviderVariant, Settings, SettingsPatch, Template, TemplateState } from './types'

type TestState = { kind: 'idle' } | { kind: 'running' } | { kind: 'ok'; latency: number; model: string } | { kind: 'error'; error: ApiError }

/**
 * 一个区域（variant）的密钥与测通。
 * 密钥只写不读（Q1，主人 12-10 定：允许在界面录入）：输入框保存后立即清空，只显示“已设置”；
 * 部署开关关闭（secret_write_enabled=false）时不显示输入框。
 */
function VariantRow({ config, provider, variant, testModel }: { config: GuideConfigValue; provider: Provider; variant: ProviderVariant; testModel: string }) {
  const [secret, setSecret] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<ApiError | null>(null)
  const [test, setTest] = useState<TestState>({ kind: 'idle' })
  const inputId = useId()
  const usable = provider.enabled && variant.enabled
  const canTest = usable && (!provider.requires_secret || variant.secret_set)

  const save = async () => {
    if (!secret.trim()) return
    setSaving(true)
    setSaveError(null)
    try {
      await config.client.setProviderSecret(provider.id, secret, variant.id)
      setSecret('')
      setTest({ kind: 'idle' })
      await config.reload()
    } catch (e) {
      setSaveError(toApiError(e))
    } finally {
      setSaving(false)
    }
  }

  const runTest = async () => {
    setTest({ kind: 'running' })
    try {
      const r = await config.client.testProvider(provider.id, { variant: variant.id, model: testModel })
      setTest({ kind: 'ok', latency: r.latency_ms, model: r.model })
    } catch (e) {
      setTest({ kind: 'error', error: toApiError(e) })
    }
  }

  return (
    <div className="flex flex-col gap-2" data-testid={`variant-${provider.id}-${variant.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        {provider.variants.length > 1 && <span className="xw-meta">{variant.name}</span>}
        {provider.requires_secret &&
          (variant.secret_set ? (
            <span className="xw-chip xw-chip-success" data-testid="secret-set">
              <Icon name="check" size={14} /> 已设置
            </span>
          ) : (
            <span className="xw-chip" data-testid="secret-unset">
              未设置密钥
            </span>
          ))}
        <span className="flex-1" />
        <button type="button" className="xw-btn" disabled={!canTest || test.kind === 'running'} onClick={() => void runTest()} title={canTest ? `用 ${testModel} 测通` : '先设置密钥'}>
          <Icon name={test.kind === 'running' ? 'spinner' : 'link'} size={14} /> 测通
        </button>
      </div>
      {provider.requires_secret && variant.secret_write_enabled && (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <label className="sr-only" htmlFor={inputId}>
            {provider.name}
            {provider.variants.length > 1 ? ` ${variant.name}` : ''} 密钥
          </label>
          <input
            id={inputId}
            className="xw-input min-w-0 flex-1"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={variant.secret_set ? '输入新密钥以替换' : '粘贴 API Key'}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          <button type="submit" className="xw-btn shrink-0" disabled={saving || !secret.trim()}>
            {saving ? <Icon name="spinner" size={14} /> : null}
            保存
          </button>
        </form>
      )}
      {provider.requires_secret && usable && !variant.secret_write_enabled && (
        <p className="xw-meta text-fg-muted">当前部署不允许在界面录入密钥，请在 ~/.config/peruse/secrets.env 中配置。</p>
      )}
      {saveError && <ErrorNotice compact error={saveError} />}
      {test.kind === 'ok' && (
        <p className="xw-meta text-success" role="status" data-testid="test-ok">
          <Icon name="check" size={14} className="mr-1 inline" />
          已连通 · {test.model} · {Math.round(test.latency)} ms
        </p>
      )}
      {test.kind === 'error' && (
        <p className="xw-meta text-error" role="alert" data-testid="test-error" data-code={test.error.code}>
          {presentError(test.error).title}：{test.error.message}
        </p>
      )}
    </div>
  )
}

/** 模型配置卡：默认仅展开当前默认或已配置的服务商，其余折叠为紧凑单行 */
function ProviderCard({ config, provider, settings }: { config: GuideConfigValue; provider: Provider; settings: Settings }) {
  const testModel = provider.id === settings.provider ? settings.model : (provider.models[0]?.id ?? '')
  const visibleVariants = provider.variants.filter((v) => (provider.enabled && v.enabled) || (provider.requires_secret && v.secret_write_enabled))
  const isDefault = provider.id === settings.provider
  const hasSecret = provider.variants.some((v) => v.secret_set)
  const [expanded, setExpanded] = useState(isDefault || hasSecret)

  return (
    <div className="xw-card flex flex-col gap-2" data-testid={`provider-${provider.id}`}>
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        style={{ background: 'transparent', border: 0, padding: 0, color: 'inherit' }}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
        <span className="font-semibold">{provider.name}</span>
        {isDefault && <span className="xw-chip xw-chip-success">默认</span>}
        {!isDefault && hasSecret && <span className="xw-chip xw-chip-success">已配置</span>}
        <span className="flex-1" />
        {!hasSecret && provider.requires_secret && <span className="xw-meta text-fg-muted">未配置</span>}
        {!provider.enabled && visibleVariants.length === 0 && !provider.requires_secret && (
          <span className="xw-meta text-fg-muted">未启用</span>
        )}
        {provider.enabled && !provider.requires_secret && <span className="xw-meta text-fg-muted">无需密钥</span>}
      </button>
      {expanded && (
        <div className="flex flex-col gap-2 pt-1" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          {visibleVariants.map((v) => (
            <VariantRow key={v.id} config={config} provider={provider} variant={v} testModel={testModel} />
          ))}
          {visibleVariants.length === 0 && provider.requires_secret && (
            <p className="xw-meta text-fg-muted">未在本机部署配置中启用，或当前部署禁止在界面录入密钥（请检查部署配置与 ~/.config/peruse/secrets.env）。</p>
          )}
        </div>
      )}
    </div>
  )
}

function ChoiceSelect({
  id,
  label,
  config,
  value,
  onChange,
  inheritLabel,
}: {
  id: string
  label: string
  config: GuideConfigValue
  value: ContractModelChoice | null
  onChange: (c: ContractModelChoice | null) => void
  inheritLabel?: string
}) {
  const options = allChoices(config.providers ?? [])
  const v = value ? choiceKey(value) : ''
  return (
    <div className="flex flex-col gap-1">
      <label className="xw-meta text-fg-muted" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="xw-input xw-select w-full"
        value={v}
        onChange={(e) => {
          const o = options.find((x) => choiceKey(x.choice) === e.target.value)
          onChange(o ? { provider: o.choice.provider, variant: o.choice.variant, model: o.choice.model } : null)
        }}
      >
        {inheritLabel && <option value="">{inheritLabel}</option>}
        {options.map((o) => (
          <option key={choiceKey(o.choice)} value={choiceKey(o.choice)}>
            {o.label}
            {o.ready ? '' : '（未配置）'}
          </option>
        ))}
      </select>
    </div>
  )
}

const USES: { use: ModelUse; label: string }[] = [
  { use: 'cards', label: '导读卡片' },
  { use: 'relevance', label: '与我相关' },
  { use: 'selection_qa', label: '划词问答' },
  { use: 'profile_extract', label: '研究画像抽取' },
]

const TEMPLATE_LABELS: Record<Template, string> = { cs_ai: '计算机 / AI', empirical_med_bio: '实证 · 医学 / 生物', theory: '理论' }

/** 当前论文的学科模板：自动识别，可手动覆盖；改动后让调用方重新载入卡片（依赖模板的卡片会变为过期） */
function TemplatePicker({ config, paperId, onChanged }: { config: GuideConfigValue; paperId: string; onChanged?: () => void }) {
  const [state, setState] = useState<TemplateState | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const id = useId()
  useEffect(() => {
    const ctl = new AbortController()
    config.client
      .getTemplate(paperId, { signal: ctl.signal })
      .then((t) => setState(t))
      .catch((e) => {
        if (!ctl.signal.aborted) setError(toApiError(e))
      })
    return () => ctl.abort()
  }, [config.client, paperId])
  const change = async (value: string) => {
    setError(null)
    try {
      setState(await config.client.setTemplate(paperId, value === '' ? null : (value as Template)))
      onChanged?.()
    } catch (e) {
      setError(toApiError(e))
    }
  }
  return (
    <div className="flex flex-col gap-1" data-testid="template-picker">
      <label className="xw-meta text-fg-muted" htmlFor={id}>
        当前论文的学科模板
      </label>
      <select id={id} className="xw-input xw-select w-full" value={state?.override ?? ''} disabled={!state} onChange={(e) => void change(e.target.value)}>
        <option value="">自动识别{state?.auto ? `（${TEMPLATE_LABELS[state.auto]}）` : ''}</option>
        {(Object.keys(TEMPLATE_LABELS) as Template[]).map((t) => (
          <option key={t} value={t}>
            {TEMPLATE_LABELS[t]}
          </option>
        ))}
      </select>
      {error && <ErrorNotice compact error={error} />}
    </div>
  )
}

/** 设置抽屉里的 F2 部分：大模型、阅读与生成偏好、高级（按用途指定模型） */
export function GuideSettings({
  config,
  paperId,
  onTemplateChanged,
  section = 'all',
}: {
  config: GuideConfigValue
  paperId?: string | null
  onTemplateChanged?: () => void
  section?: 'all' | 'models' | 'reading'
}) {
  const { settings, providers } = config
  const [saveError, setSaveError] = useState<ApiError | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(() => !!settings && Object.values(settings.models_by_use).some(Boolean))
  const uid = useId()

  const save = async (patch: SettingsPatch) => {
    setSaveError(null)
    try {
      await config.saveSettings(patch)
    } catch (e) {
      setSaveError(toApiError(e))
    }
  }

  if (config.loadError) {
    return (
      <section className="flex flex-col gap-3">
        <h3 className="font-semibold">大模型</h3>
        <ErrorNotice
          compact
          error={config.loadError}
          actions={
            <button type="button" className="xw-btn" onClick={() => void config.reload()}>
              <Icon name="retry" size={14} /> 重新读取
            </button>
          }
        />
      </section>
    )
  }
  if (!settings || !providers) {
    return (
      <section className="flex flex-col gap-3">
        <h3 className="font-semibold">大模型</h3>
        <p className="flex items-center gap-2 text-fg-muted" aria-busy="true">
          <Icon name="spinner" size={16} /> 正在读取模型配置…
        </p>
      </section>
    )
  }

  const defModel = findModel(providers, {
    provider: settings.provider,
    variant: settings.variant,
    model: settings.model,
  }).model
  const currentThinking = settings.thinking ?? defModel?.reasoning ?? false
  const showModels = section === 'all' || section === 'models'
  const showReading = section === 'all' || section === 'reading'
  return (
    <>
      {showModels && (
      <section className="flex flex-col gap-3" aria-labelledby={`${uid}-llm`}>
        <h3 id={`${uid}-llm`} className="font-semibold">
          大模型
        </h3>
        <ChoiceSelect
          id={`${uid}-default`}
          label="默认模型（未按用途单独指定时使用）"
          config={config}
          value={{ provider: settings.provider, variant: settings.variant, model: settings.model }}
          onChange={(c) => c && void save(c)}
        />
        {defModel?.thinking_toggle && (
          <label className="flex items-center gap-2" data-testid="thinking-toggle">
            <input
              type="checkbox"
              checked={Boolean(currentThinking)}
              onChange={(e) => void save({ thinking: e.target.checked })}
            />
            开启深度思考模式（适合复杂方法推导，耗时与 token 更高）
          </label>
        )}
        {defModel?.reasoning && !defModel?.thinking_toggle && (
          <p className="xw-meta text-fg-muted">这是推理模型，思考过程可在卡片菜单中按需展开。</p>
        )}
        {providers.map((p) => (
          <ProviderCard key={p.id} config={config} provider={p} settings={settings} />
        ))}
      </section>
      )}

      {showReading && (
      <section className="flex flex-col gap-3">
        <h3 className="font-semibold">阅读与生成</h3>
        <div className="flex flex-col gap-2">
          <span className="xw-meta text-fg-muted">默认导览语言</span>
          <Segment label="默认导览语言" value={settings.lang} onChange={(lang) => void save({ lang })} options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]} />
        </div>
        {paperId && <TemplatePicker config={config} paperId={paperId} onChanged={onTemplateChanged} />}
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={settings.auto_generate} onChange={(e) => void save({ auto_generate: e.target.checked })} />
          首次确认发送后，打开新论文自动生成 AI 导读卡片
        </label>
        <div className="flex flex-col gap-1">
          <label className="xw-meta text-fg-muted" htmlFor={`${uid}-think`}>
            思考预算（256–100000 token，留空使用默认）
          </label>
          <input
            id={`${uid}-think`}
            className="xw-input w-full"
            type="number"
            inputMode="numeric"
            min={256}
            max={100000}
            step={1}
            key={settings.thinking_budget ?? 'none'}
            defaultValue={settings.thinking_budget ?? ''}
            onBlur={(e) => {
              const raw = e.target.value.trim()
              if (raw === '') {
                if (settings.thinking_budget !== null) void save({ thinking_budget: null })
                return
              }
              const n = Number(raw)
              if (!Number.isInteger(n) || n < 256 || n > 100000) {
                setSaveError(toApiError(new Error('思考预算应为 256–100000 的整数')))
                return
              }
              if (n !== settings.thinking_budget) void save({ thinking_budget: n })
            }}
          />
        </div>
      </section>
      )}

      {showModels && (
      <section className="flex flex-col gap-3">
        <button type="button" className="xw-linkbtn self-start font-semibold" aria-expanded={advancedOpen} aria-controls={`${uid}-adv`} onClick={() => setAdvancedOpen((o) => !o)}>
          <Icon name={advancedOpen ? 'chevron-down' : 'chevron-right'} size={14} /> 高级：按用途指定模型
        </button>
        {advancedOpen && (
          <div id={`${uid}-adv`} className="flex flex-col gap-3">
            <p className="xw-meta text-fg-muted">不指定则继承默认模型，可分别为导读卡片、相关度、划词问答和画像抽取指定不同模型。</p>
            {USES.map((u) => (
              <div key={u.use} className="flex flex-col gap-1">
                <ChoiceSelect
                  id={`${uid}-${u.use}`}
                  label={u.label}
                  config={config}
                  value={settings.models_by_use[u.use] ?? null}
                  inheritLabel="继承默认模型"
                  onChange={(c) => void save({ models_by_use: { [u.use]: c } })}
                />
              </div>
            ))}
            {Object.values(settings.models_by_use).some(Boolean) && (
              <button type="button" className="xw-btn self-start" onClick={() => void save({ models_by_use: null })}>
                全部恢复默认
              </button>
            )}
          </div>
        )}
      </section>
      )}
      {saveError && <ErrorNotice compact error={saveError} />}
    </>
  )
}
