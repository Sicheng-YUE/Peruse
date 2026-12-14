import type { EgressPlan } from '../api/v02Types'
import { Icon } from '../components/Icon'

export interface EgressConsentDialogProps {
  open: boolean
  plan: EgressPlan | null
  errorMessage?: string | null
  busy?: boolean
  confirmLabel?: string
  busyLabel?: string
  description?: string
  onConfirm: () => void
  onRetryPlan?: () => void
  onClose: () => void
}

/**
 * 首次向某模型服务发送前的确认弹层（规格 §4.1 & §6.4）：
 * - 确认后写入设置 egress_ack（按 provider:variant），并自动触发该篇卡片生成
 * - 当 GET /egress 失败（如 404）或 plan 缺失时，显示可重试错误态，绝不静默失败
 */
export function EgressConsentDialog({
  open,
  plan,
  errorMessage = null,
  busy = false,
  confirmLabel = '确认发送并自动生成',
  busyLabel = '正在确认并生成…',
  description,
  onConfirm,
  onRetryPlan,
  onClose,
}: EgressConsentDialogProps) {
  if (!open) return null

  const destination = plan?.destination ?? null

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="首次发送确认"
      data-testid="egress-consent-dialog"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div className="modal-panel egress-consent-panel">
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="egress" size={18} />
            <h2 style={{ margin: 0, fontSize: 18 }}>首次发送到外部模型服务确认</h2>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-square"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!destination ? (
            <div className="timeout-box" role="alert" data-testid="egress-plan-error">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Icon name="alert" size={18} />
                <span>
                  {errorMessage ?? '无法获取模型发送计划，暂时无法确认发送目标。请重试拉取发送计划或检查后端服务。'}
                </span>
              </div>
            </div>
          ) : (
            <>
              <div className="block-fact">
                <div className="encoding-label fact">发送目的地</div>
                <div style={{ fontSize: 15, fontWeight: 600 }}>
                  {destination.provider_name}（{destination.region_label}
                  {destination.variant ? ` · ${destination.variant}` : ''}）
                  {plan?.model ? ` · ${plan.model}` : ''}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>本次将发送的内容</div>
                <ul className="egress-list">
                  {(plan?.sends ?? []).map((item) => (
                    <li key={item.what}>
                      <span>{item.label}</span>
                      <span style={{ color: 'var(--fg-muted)' }}>
                        约 {item.approx_tokens.toLocaleString()} tokens
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              {plan?.also && plan.also.length > 0 && (
                <div data-testid="egress-consent-also" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {plan.also.map((entry, idx) => (
                    <div
                      key={`${entry.destination?.provider ?? 'none'}-${entry.destination?.variant ?? idx}`}
                      className="block-fact"
                    >
                      <div className="encoding-label fact">附加发送目的地</div>
                      {entry.destination ? (
                        <div style={{ fontSize: 15, fontWeight: 600 }}>
                          {entry.destination.provider_name}（{entry.destination.region_label}
                          {entry.destination.variant ? ` · ${entry.destination.variant}` : ''}）
                          {entry.model ? ` · ${entry.model}` : ''}
                        </div>
                      ) : (
                        <div style={{ fontSize: 14, color: 'var(--fg-muted)' }}>未配置附加目的地模型</div>
                      )}
                      {entry.sends.length > 0 && (
                        <ul className="egress-list" style={{ marginTop: 6 }}>
                          {entry.sends.map((item) => (
                            <li key={item.what}>
                              <span>{item.label}</span>
                              <span style={{ color: 'var(--fg-muted)' }}>
                                约 {item.approx_tokens.toLocaleString()} tokens
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div>
                <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>绝不发送的内容</div>
                <div style={{ fontSize: 14, color: 'var(--fg-secondary)' }}>
                  {(plan?.never_sends ?? []).join(' · ')}
                </div>
              </div>

              <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-muted)' }}>
                {description ??
                  (plan?.also && plan.also.length > 0
                    ? `确认后将同时记住上述 ${1 + plan.also.filter((e) => Boolean(e.destination)).length} 个模型服务的发送许可，并立即开始自动生成本篇全景卡片。你可随时在设置抽屉撤销。`
                    : `确认后将记住该模型服务（${destination.provider}:${destination.variant}）的发送许可，并立即开始自动生成本篇全景卡片。你可随时在设置抽屉撤销。`)}
              </p>
            </>
          )}
        </div>

        <div className="modal-foot" style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            暂不发送
          </button>
          {!destination ? (
            onRetryPlan && (
              <button type="button" className="btn-primary" onClick={onRetryPlan} disabled={busy}>
                <Icon name="retry" size={14} />
                {busy ? '正在拉取计划…' : '重试拉取计划'}
              </button>
            )
          ) : (
            <button type="button" className="btn-primary" onClick={onConfirm} disabled={busy}>
              {busy ? busyLabel : confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
