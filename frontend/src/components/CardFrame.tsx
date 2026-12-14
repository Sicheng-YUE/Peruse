import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { CardLifecycleState, EgressPlan } from '../api/v02Types'
import { EgressPopover } from './EgressPopover'
import { Icon } from './Icon'

export interface CardFrameProps {
  title: string
  state: CardLifecycleState
  errorMessage?: string | null
  hasPreviousResult?: boolean
  slow?: boolean
  modelLabel?: string | null
  showChildrenWhileRunning?: boolean
  egressPlan?: EgressPlan | null
  thinkingText?: string | null
  /** 隐藏外层标题行（用于精读页已被 Tab 标题承载的场景） */
  hideHeader?: boolean
  onRetry?: () => void
  onCancel?: () => void
  onSwitchModelRetry?: () => void
  onOpenSettings?: () => void
  skeleton?: ReactNode
  children: ReactNode
}

/**
 * AI 卡片统一外壳与状态机（v2.0 降噪版）：
 * 将低频的「模型名 / 重新生成 / 思考过程 / 发往何处」收进右上角 `···` 菜单，减少页面视觉噪点。
 */
export function CardFrame({
  title,
  state,
  errorMessage,
  hasPreviousResult = false,
  slow = false,
  modelLabel = null,
  showChildrenWhileRunning = false,
  egressPlan,
  thinkingText = null,
  hideHeader = false,
  onRetry,
  onCancel,
  onSwitchModelRetry,
  onOpenSettings,
  skeleton,
  children,
}: CardFrameProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [egressOpen, setEgressOpen] = useState(false)
  const [thinkingOpen, setThinkingOpen] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onDocClick = (e: MouseEvent) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onDocClick)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDocClick)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const hasTools = Boolean(thinkingText || (state === 'ready' && onRetry) || egressPlan || (modelLabel && state === 'ready'))

  return (
    <section className="card-frame" aria-label={title}>
      {!hideHeader && (
        <div className="card-frame-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h2 className="card-frame-title">{title}</h2>
            {state === 'failed' && hasPreviousResult && (
              <span className="card-prev-tag">上次结果</span>
            )}
          </div>

          {hasTools && (
            <div className="card-frame-tools" ref={menuWrapRef}>
              <div className="overflow-menu-wrap">
                <button
                  type="button"
                  className="icon-btn icon-btn-square card-more-btn"
                  onClick={() => {
                    setMenuOpen((v) => !v)
                    setEgressOpen(false)
                  }}
                  aria-label={`「${title}」更多选项`}
                  aria-expanded={menuOpen}
                  title="模型信息与重新生成"
                >
                  <Icon name="more" size={16} />
                </button>
                {menuOpen && (
                  <div className="overflow-menu" role="menu">
                    {modelLabel && state === 'ready' && (
                      <div className="overflow-menu-meta">模型：{modelLabel}</div>
                    )}
                    {thinkingText && (
                      <button
                        type="button"
                        role="menuitem"
                        className="overflow-menu-item"
                        onClick={() => {
                          setThinkingOpen((v) => !v)
                          setMenuOpen(false)
                        }}
                        data-testid="card-thinking-toggle"
                      >
                        <span>{thinkingOpen ? '收起思考过程' : '查看思考过程'}</span>
                      </button>
                    )}
                    {state === 'ready' && onRetry && (
                      <button
                        type="button"
                        role="menuitem"
                        className="overflow-menu-item"
                        onClick={() => {
                          setMenuOpen(false)
                          onRetry()
                        }}
                        aria-label={`用当前模型重新生成「${title}」`}
                        data-testid="card-regenerate-btn"
                      >
                        <Icon name="retry" size={14} />
                        <span>重新生成</span>
                      </button>
                    )}
                    {egressPlan && (
                      <button
                        type="button"
                        role="menuitem"
                        className="overflow-menu-item"
                        onClick={() => {
                          setMenuOpen(false)
                          setEgressOpen((v) => !v)
                        }}
                        aria-label={`查看「${title}」发往何处`}
                      >
                        <Icon name="egress" size={14} />
                        <span>查看发往何处</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              {egressPlan && (
                <EgressPopover open={egressOpen} plan={egressPlan} onClose={() => setEgressOpen(false)} />
              )}
            </div>
          )}
        </div>
      )}

      {(state === 'queued' || state === 'running') && slow && (
        <div className="card-stale-bar" role="status">
          <span>仍在生成 · 耗时较长，可继续等待或取消此卡片</span>
          {onCancel && (
            <button type="button" className="btn-ghost" style={{ padding: '4px 10px' }} onClick={onCancel}>
              取消该卡片
            </button>
          )}
        </div>
      )}

      {thinkingText && thinkingOpen && (
        <div
          className="block-fact"
          style={{ marginBottom: 12, fontSize: 13, color: 'var(--fg-secondary)', whiteSpace: 'pre-wrap', maxHeight: 220, overflowY: 'auto' }}
          data-testid="card-thinking-body"
        >
          {thinkingText}
        </div>
      )}

      {state === 'stale' && (
        <div className="card-stale-bar" role="status">
          <span>论文版本、模板或画像已变，当前展示上次结果。</span>
          {onRetry && (
            <button type="button" className="btn-ghost" style={{ padding: '4px 10px' }} onClick={onRetry}>
              <Icon name="retry" size={14} />
              重新生成
            </button>
          )}
        </div>
      )}

      {state === 'failed' && (
        <div className="timeout-box" role="alert">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Icon name="alert" size={18} />
            <span>{errorMessage ?? '该卡片生成失败，其余证据与原文阅读不受影响。'}</span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {onRetry && (
              <button type="button" className="btn-ghost" onClick={onRetry}>
                <Icon name="retry" size={14} />
                重试该卡片
              </button>
            )}
            {onSwitchModelRetry && (
              <button type="button" className="btn-ghost" onClick={onSwitchModelRetry}>
                换模型重试
              </button>
            )}
          </div>
        </div>
      )}

      {state === 'unavailable' && (
        <div
          className="block-unverified"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
        >
          <span>尚未配置模型服务，原文与原图仍可正常阅读。</span>
          {onOpenSettings && (
            <button type="button" className="btn-ghost" onClick={onOpenSettings}>
              去设置
            </button>
          )}
        </div>
      )}

      {state === 'unavailable' && !hasPreviousResult ? null : state === 'missing' ? (
        <div className="block-unverified" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <span>尚未生成本项解读，点击即可开始。</span>
          {onRetry && (
            <button type="button" className="btn-primary" style={{ padding: '5px 12px' }} onClick={onRetry}>
              生成解读
            </button>
          )}
        </div>
      ) : (state === 'queued' || state === 'running') && skeleton && !showChildrenWhileRunning ? (
        skeleton
      ) : (
        children
      )}
    </section>
  )
}
