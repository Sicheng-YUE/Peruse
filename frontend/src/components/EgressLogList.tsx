import { useCallback, useEffect, useState } from 'react'
import type { ApiClient, ApiError } from '../api/types'
import { toApiError } from '../api/errors'
import type { EgressLogItem } from '../api/v02Types'
import type { Provider } from '../guide/types'
import { EGRESS_LOG_LIMIT, egressUseLabel, formatEgressTime, formatTokens } from '../lib/egressLog'

function providerName(item: EgressLogItem, providers: Provider[] | null | undefined): string {
  const p = providers?.find((x) => x.id === item.provider)
  const name = p?.name ?? item.provider
  const variant = p?.variants.find((v) => v.id === item.variant)
  return variant && p && p.variants.length > 1 ? `${name}（${variant.name}）` : name
}

type LoadState =
  | { phase: 'loading' }
  | { phase: 'error'; error: ApiError }
  | { phase: 'ready'; items: EgressLogItem[] }

/**
 * 设置抽屉「发送记录」：最近 100 次模型调用的元数据（时间、用途、provider、模型、输入 / 缓存命中 / 输出 token）。
 * 后端只保存这些元数据，不含正文、选区、画像摘要、密钥或路径；缓存命中不产生记录。
 */
export function EgressLogList({
  client,
  open,
  providers,
}: {
  client: ApiClient | null | undefined
  open: boolean
  providers?: Provider[] | null
}) {
  const [state, setState] = useState<LoadState>({ phase: 'loading' })
  const [tick, setTick] = useState(0)
  const supported = Boolean(client?.getEgressLog)

  useEffect(() => {
    if (!open || !client?.getEgressLog) return
    const ctrl = new AbortController()
    client
      .getEgressLog(EGRESS_LOG_LIMIT, { signal: ctrl.signal })
      .then((items) => {
        if (!ctrl.signal.aborted) setState({ phase: 'ready', items: items.slice(0, EGRESS_LOG_LIMIT) })
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setState({ phase: 'error', error: toApiError(err) })
      })
    return () => ctrl.abort()
  }, [open, client, tick])

  const retry = useCallback(() => {
    setState({ phase: 'loading' })
    setTick((t) => t + 1)
  }, [])

  if (!supported) return null

  return (
    <section className="setting-group egress-log" aria-labelledby="egress-log-title">
      <div className="setting-label" id="egress-log-title">
        发送记录
      </div>
      <p className="setting-desc">最近 {EGRESS_LOG_LIMIT} 次模型调用。只记录时间、用途、模型和 token 数，不含论文正文、选区或画像内容；命中本地缓存的不会产生记录。</p>
      {state.phase === 'loading' && (
        <p className="setting-desc" role="status">
          正在读取发送记录…
        </p>
      )}
      {state.phase === 'error' && (
        <div className="egress-log-error" role="alert">
          <span>发送记录读取失败：{state.error.message}</span>
          <button type="button" className="btn-ghost" onClick={retry}>
            重试
          </button>
        </div>
      )}
      {state.phase === 'ready' && state.items.length === 0 && <p className="setting-desc">暂无发送记录。</p>}
      {state.phase === 'ready' && state.items.length > 0 && (
        <ol className="egress-log-list" aria-label={`发送记录，共 ${state.items.length} 条`} tabIndex={0}>
          {state.items.map((item, i) => (
            <li key={`${item.at}-${i}`} className="egress-log-item" data-outcome={item.outcome}>
              <div className="egress-log-head">
                <time dateTime={item.at} className="egress-log-time">
                  {formatEgressTime(item.at)}
                </time>
                <span className="egress-log-use">{egressUseLabel(item)}</span>
                {item.outcome === 'failed' && <span className="egress-log-failed">失败</span>}
              </div>
              <div className="egress-log-model">
                {providerName(item, providers)} · {item.model}
                {item.thinking ? ' · 思考' : ''}
              </div>
              <dl className="egress-log-tokens">
                <div>
                  <dt>输入</dt>
                  <dd>{formatTokens(item.input_tokens)}</dd>
                </div>
                <div>
                  <dt>缓存命中</dt>
                  <dd>{formatTokens(item.cache_hit_tokens)}</dd>
                </div>
                <div>
                  <dt>输出</dt>
                  <dd>{formatTokens(item.output_tokens)}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
