import type { CardLifecycleState, RelevanceContent } from '../api/v02Types'

export interface PersonaLineProps {
  state: CardLifecycleState
  relevance: Partial<RelevanceContent> | undefined
  perspective?: 'profile' | 'generic'
  hasProfile?: boolean
  onSwitchToProfile?: () => void
  onOpenProfile?: () => void
}

/**
 * 一句话「与我方向的关系」（规格 §3.2 & §3.5）：
 * - 有画像（basis=profile）且 verified/anchored：天青虚线左框 + 「基于画像：<档案名>」
 * - summary.verification === 'unverified'：灰点线待核对块，不得按正常个人视角渲染
 * - 生成中（queued/running）：骨架行
 * - 失败（failed）：整行隐藏，不报错
 * - 无画像：显示一行引导文案与前往画像页链接
 */
export function PersonaLine({
  state,
  relevance,
  perspective = 'profile',
  hasProfile = false,
  onSwitchToProfile,
  onOpenProfile,
}: PersonaLineProps) {
  if (state === 'failed') {
    return null
  }

  const isLoading = state === 'running' || state === 'queued'
  const summary = relevance?.summary
  const isProfile = relevance?.basis === 'profile' && Boolean(summary?.text)
  const isUnverified = Boolean(summary && summary.verification === 'unverified')
  const isExample = Boolean(relevance?.profile_name && relevance.profile_name.includes('示例'))

  return (
    <section className="block-persona persona-card-v2" aria-label="与我方向的关系" data-testid="persona-line">
      <div className="persona-card-head">
        <div className="encoding-label persona" style={{ margin: 0 }}>
          {isProfile && relevance?.profile_name
            ? `与我方向的关系 · ${relevance.profile_name}`
            : '与我方向的关系'}
        </div>
        <div className="persona-card-badges">
          {isProfile && isUnverified && (
            <span
              className="persona-soft-badge"
              title="个人视角是对整篇论文与研究画像的综合推演，并非原文逐字句"
            >
              综合推演
            </span>
          )}
          {isExample && onOpenProfile && (
            <button type="button" className="cite-link persona-example-link" onClick={onOpenProfile}>
              当前为示例画像 · 替换为我的方向 →
            </button>
          )}
        </div>
      </div>
      {isLoading && !summary ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
          <div className="skeleton-line" style={{ width: '88%' }} />
          <div className="skeleton-line" style={{ width: '56%' }} />
        </div>
      ) : isProfile && summary ? (
        <p className="persona-summary-text">{summary.text}</p>
      ) : perspective === 'generic' && hasProfile ? (
        <div className="persona-inline-row">
          <span>当前以通用视角查看（按论文自身要点分布），未套用个人研究画像。</span>
          {onSwitchToProfile && (
            <button type="button" className="cite-link" onClick={onSwitchToProfile}>
              切回个人视角
            </button>
          )}
        </div>
      ) : (
        <div className="persona-inline-row">
          <span>设置研究画像后，可自动判断本文与你课题的相关度及必读章节。</span>
          {onOpenProfile ? (
            <button type="button" className="cite-link" onClick={onOpenProfile}>
              前往设置研究画像
            </button>
          ) : (
            <a className="cite-link" href="#/profile">
              前往设置研究画像
            </a>
          )}
        </div>
      )}
    </section>
  )
}
