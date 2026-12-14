import { useEffect, useRef } from 'react'
import type { EgressPlan } from '../api/v02Types'
import { Icon } from './Icon'

export interface EgressPopoverProps {
  open: boolean
  plan: EgressPlan
  onClose: () => void
}

/**
 * 「发往何处」透明提示弹层外壳（规格 §3.4 / §6.4，数据对齐 api-v02 §9）。
 */
export function EgressPopover({ open, plan, onClose }: EgressPopoverProps) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onPointer = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onPointer)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div ref={ref} className="egress-popover" role="dialog" aria-label="发往何处说明" data-testid="egress-popover">
      <div className="egress-popover-head">
        <strong>发往何处</strong>
        <button type="button" className="icon-btn icon-btn-square" style={{ width: 26, height: 26 }} onClick={onClose} aria-label="关闭发往何处">
          <Icon name="close" size={14} />
        </button>
      </div>

      {plan.destination ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div>
            目的地：<strong>{plan.destination.provider_name}</strong>（{plan.destination.local ? '本机，不出本机' : plan.destination.region_label}）
          </div>
          {plan.model && (
            <div style={{ color: 'var(--fg-secondary)' }}>
              模型：{plan.model} · {plan.thinking ? '开启思考' : '标准模式'}
            </div>
          )}
          <div style={{ color: 'var(--fg-secondary)' }}>
            缓存：{plan.will_hit_cache ? '已命中本地缓存，本次不会发送请求' : '将向模型发送请求'}
          </div>
        </div>
      ) : (
        <div style={{ color: 'var(--fg-muted)' }}>尚未配置模型服务，当前不会向外发送任何数据。</div>
      )}

      <div>
        <div style={{ fontWeight: 600 }}>本次会发送</div>
        <ul className="egress-list">
          {plan.sends.map((s) => (
            <li key={s.what}>
              {s.label}（约 {s.approx_tokens.toLocaleString()} tokens）
            </li>
          ))}
        </ul>
      </div>

      {plan.also && plan.also.length > 0 && (
        <div data-testid="egress-popover-also" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontWeight: 600 }}>附加目的地</div>
          {plan.also.map((entry, idx) => (
            <div
              key={`${entry.destination?.provider ?? 'none'}-${entry.destination?.variant ?? idx}`}
              style={{
                borderLeft: '2px solid var(--border-strong)',
                paddingLeft: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              {entry.destination ? (
                <div>
                  <strong>{entry.destination.provider_name}</strong>（
                  {entry.destination.local ? '本机，不出本机' : entry.destination.region_label}
                  {entry.destination.variant ? ` · ${entry.destination.variant}` : ''}）
                  {entry.model ? ` · ${entry.model}` : ''}
                  {entry.thinking ? ' · 开启思考' : ''}
                </div>
              ) : (
                <div style={{ color: 'var(--fg-muted)' }}>未配置附加目的地模型</div>
              )}
              {entry.sends.length > 0 && (
                <ul className="egress-list">
                  {entry.sends.map((s) => (
                    <li key={s.what}>
                      {s.label}（约 {s.approx_tokens.toLocaleString()} tokens）
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}

      <div>
        <div style={{ fontWeight: 600 }}>绝不会发送</div>
        <div style={{ color: 'var(--fg-muted)', marginTop: 4 }}>{plan.never_sends.join(' · ')}</div>
      </div>
    </div>
  )
}
