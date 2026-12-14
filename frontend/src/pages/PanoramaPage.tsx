import { useContext, useState } from 'react'
import type { AdaptiveWidgetId, AdaptiveWorkspacePlan } from '../api/adaptiveTypes'
import { ApiContext } from '../api/context'
import type { ApiError, NormalizedPaperDoc } from '../api/types'
import type { CardsView, EgressPlan, PaperV2, Structure } from '../api/v02Types'
import { AdaptiveIcon, archetypeIconName, widgetIconName } from '../components/AdaptiveIcon'
import { EgressPopover } from '../components/EgressPopover'
import { Icon } from '../components/Icon'
import { PanoramaMarginalia } from '../components/PaperMargins'
import { BlueprintFlow } from '../panorama/BlueprintFlow'
import { ClaimEvidenceList } from '../panorama/ClaimEvidenceList'
import { EgressConsentDialog } from '../panorama/EgressConsentDialog'
import { FigureHero } from '../panorama/FigureHero'
import { PersonaLine } from '../panorama/PersonaLine'
import { SectionHeatBar } from '../panorama/SectionHeatBar'
import { usePanoramaData } from '../panorama/usePanoramaData'

export interface PanoramaPageProps {
  paper: PaperV2 | null
  doc?: NormalizedPaperDoc | null
  structure: Structure | null
  cardsView: CardsView | null
  adaptivePlan?: AdaptiveWorkspacePlan | null
  egressPlan: EgressPlan | null
  activeProfileName?: string | null
  loading?: boolean
  error?: ApiError | null
  cardsError?: ApiError | null
  settingsOpen?: boolean
  onRetryCard: () => void
  onRetryLoad?: () => void
  /** 解析失败时重新提交解析任务 */
  onRetryParse?: () => void
  onBackToShelf?: () => void
  onOpenSettings: () => void
  onOpenProfile?: () => void
  onOpenPdfPage?: (page?: number) => void
  onOpenAdaptiveTab?: (tabId: 'context' | AdaptiveWidgetId) => void
  onDrillDown: (blockId: string, originLabel: string, cellId?: string) => void
  onNotify: (msg: string) => void
}

export function PanoramaPage({
  paper,
  doc = null,
  structure,
  cardsView: initialCardsView,
  adaptivePlan = null,
  egressPlan: initialEgressPlan,
  activeProfileName = null,
  loading = false,
  error = null,
  cardsError: initialCardsError = null,
  settingsOpen = false,
  onRetryCard,
  onRetryLoad,
  onRetryParse,
  onBackToShelf,
  onOpenSettings,
  onOpenProfile,
  onOpenPdfPage,
  onOpenAdaptiveTab,
  onDrillDown,
  onNotify,
}: PanoramaPageProps) {
  const client = useContext(ApiContext)
  const paperId = structure?.paper_id ?? paper?.id ?? doc?.paper_id ?? null
  const [headerEgressOpen, setHeaderEgressOpen] = useState(false)

  const live = usePanoramaData({
    client,
    paperId,
    structure,
    initialCardsView,
    initialEgressPlan,
    initialCardsError,
    settingsOpen,
    onOpenSettings,
    onNotify,
    onFallbackRetry: onRetryCard,
  })

  if (error && !structure) {
    const isNotFound = error.code === 'NOT_FOUND'
    const parseFailed = paper?.status === 'failed'
    const isParsing = !parseFailed && (error.code === 'DOC_NOT_READY' || error.code === 'STRUCTURE_NOT_READY')
    return (
      <main className="panorama-shell">
        <div className="block-unverified" role="alert" data-testid="panorama-error">
          <div className="encoding-label unverified">
            {isNotFound
              ? '论文不存在 (404)'
              : parseFailed
                ? '论文解析失败'
                : isParsing
                  ? '论文解析中 (409)'
                  : `论文加载失败 (${error.code})`}
          </div>
          <p style={{ margin: '6px 0 12px', fontSize: 15 }}>{error.message}</p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {isNotFound && onBackToShelf ? (
              <button type="button" className="btn-primary" onClick={onBackToShelf}>
                返回书架
              </button>
            ) : (
              <>
                {(isParsing || parseFailed) && paper?.viewer_ready && onOpenPdfPage && (
                  <button type="button" className="btn-primary" onClick={() => onOpenPdfPage(1)}>
                    先在 PDF 原版中阅读
                  </button>
                )}
                {parseFailed && onRetryParse ? (
                  <button type="button" className="btn-ghost" onClick={onRetryParse}>
                    <Icon name="retry" size={14} />
                    重试解析
                  </button>
                ) : (
                  onRetryLoad && (
                    <button type="button" className="btn-ghost" onClick={onRetryLoad}>
                      <Icon name="retry" size={14} />
                      重试加载
                    </button>
                  )
                )}
              </>
            )}
          </div>
        </div>
      </main>
    )
  }

  const blueprint = live.getBlueprint()
  const claims = live.getClaims()
  const relevance = live.getRelevance()

  const preferredHeroId = blueprint?.hero_figure_id ?? structure?.hero_figure_id ?? null
  const heroFigure =
    (preferredHeroId ? structure?.figures.find((f) => f.figure_id === preferredHeroId) : null) ??
    (structure?.hero_figure_id ? structure.figures.find((f) => f.figure_id === structure.hero_figure_id) : null) ??
    structure?.figures[0] ??
    null

  const hotspotsKey = heroFigure ? (`hotspots:${heroFigure.figure_id}` as const) : null
  const hotspotsCard = hotspotsKey ? live.cardsView?.cards[hotspotsKey] : undefined
  const hotspotsContent = live.getHotspots(heroFigure?.figure_id ?? null)
  const hotspotsState = live.cardsError
    ? live.cardsError.code === 'PROVIDER_NOT_CONFIGURED'
      ? 'unavailable'
      : 'failed'
    : (hotspotsCard?.state ?? (loading ? 'running' : 'missing'))

  const blueprintCard = live.cardsView?.cards.blueprint
  const blueprintState = live.cardsError
    ? live.cardsError.code === 'PROVIDER_NOT_CONFIGURED'
      ? 'unavailable'
      : 'failed'
    : (blueprintCard?.state ?? (loading ? 'running' : 'missing'))

  const claimsCard = live.cardsView?.cards.claims
  const claimsState = live.cardsError
    ? live.cardsError.code === 'PROVIDER_NOT_CONFIGURED'
      ? 'unavailable'
      : 'failed'
    : (claimsCard?.state ?? (loading ? 'running' : 'missing'))

  const relevanceCard = live.cardsView?.cards.relevance
  const relevanceState = relevanceCard?.state ?? (loading ? 'running' : 'ready')

  const needsManualTrigger =
    !live.isModelUnconfigured &&
    Boolean(live.cardsView) &&
    !live.cardsView?.auto_generate &&
    (blueprintState === 'missing' || claimsState === 'missing' || blueprintState === 'stale')

  const modelLabelOf = (card: typeof blueprintCard) =>
    card?.result?.model ? `${card.result.model.provider}/${card.result.model.model}` : null

  return (
    <>
      <PanoramaMarginalia
        pageCount={paper?.metadata.page_count}
        hasAdaptive={Boolean(adaptivePlan)}
      />
      <main className="panorama-shell xw-page-enter">
        <header className="panorama-header">
        <h1>{paper?.metadata.title ?? doc?.metadata.title ?? '论文全景'}</h1>
        <div className="panorama-meta-line">
          <span>
            {paper?.metadata.page_count ? `${paper.metadata.page_count} 页 · ` : ''}
            {structure ? `${structure.figures.length} 图 · ${structure.tables.length} 表` : '结构解析中'}
          </span>
          {modelLabelOf(blueprintCard) && (
            <div className="overflow-menu-wrap">
              <button
                type="button"
                className="panorama-ai-pill"
                onClick={() => setHeaderEgressOpen((v) => !v)}
                aria-expanded={headerEgressOpen}
                title="查看 AI 导读所使用的模型与数据发送说明"
              >
                <Icon name="egress" size={13} />
                <span>AI 导读 · {modelLabelOf(blueprintCard)}</span>
              </button>
              {live.egressPlan && (
                <EgressPopover open={headerEgressOpen} plan={live.egressPlan} onClose={() => setHeaderEgressOpen(false)} />
              )}
            </div>
          )}
        </div>
      </header>

      {/* 一句话看懂这篇论文（核心导读，首屏即达） */}
      {(blueprint?.tldr?.text || blueprintState === 'running' || blueprintState === 'queued') && (
        <section className="panorama-tldr" aria-label="一句话看懂这篇论文" data-testid="panorama-tldr">
          <div className="panorama-tldr-label">一句话看懂这篇论文</div>
          {blueprint?.tldr?.text ? (
            <>
              <p className="panorama-tldr-text">{blueprint.tldr.text}</p>
              {blueprint.tldr.emphasis_reason && (
                <p className="panorama-tldr-insight">
                  <strong>核心突破：</strong>
                  {blueprint.tldr.emphasis_reason}
                </p>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }} aria-busy="true">
              <div className="skeleton-line" style={{ width: '92%', height: 16 }} />
              <div className="skeleton-line" style={{ width: '68%', height: 16 }} />
            </div>
          )}
        </section>
      )}

      {/* 模型未配置降级提示：原图与热力条降级版不受影响（规格 §6.2） */}
      {live.isModelUnconfigured && (
        <div className="panorama-banner unconfigured" role="status" data-testid="unconfigured-banner">
          <span>当前未配置模型服务：核心原图、原文阅读与章节热力条（按篇幅降级版）仍可正常使用。</span>
          <button type="button" className="btn-ghost" onClick={onOpenSettings}>
            去配置模型
          </button>
        </div>
      )}

      {/* 首次发送确认 / 手动触发生成条（规格 §4.1 & §6.4） */}
      {live.needsEgressConsent && live.egressPlan?.destination && (
        <div className="panorama-banner" role="region" aria-label="首次发送确认提示" data-testid="egress-consent-banner">
          <span>
            生成 AI 导读 · 将发送到 {live.egressPlan.destination.provider_name}（
            {live.egressPlan.destination.region_label}）
          </span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn-primary" onClick={() => live.setConsentOpen(true)}>
              确认发送并自动生成
            </button>
          </div>
        </div>
      )}

      {!live.needsEgressConsent && needsManualTrigger && (
        <div className="panorama-banner" role="region" aria-label="手动生成导读" data-testid="manual-generate-banner">
          <span>已关闭自动生成，可按需生成本篇 AI 全景卡片。</span>
          <button type="button" className="btn-primary" onClick={() => void live.triggerGenerateAll(false)}>
            生成 AI 导读
          </button>
        </div>
      )}

      {/* 2.2 纸墨学刊 AI 自适应工作台预告卡 */}
      {adaptivePlan && (
        <section className="xw-pano-adaptive" aria-label="AI 定制视觉工作台" data-testid="panorama-adaptive-card">
          <div className="xw-pano-adaptive-top">
            <div className="xw-pano-adaptive-title">
              <span className="xw-kicker">
                <i className="xw-kicker-dot" />
                <AdaptiveIcon name={archetypeIconName(adaptivePlan.archetype.id)} size={13} />
                <span>{adaptivePlan.archetype.label}</span>
              </span>
              <span className="xw-mono-meta">
                {adaptivePlan.archetype.fingerprint.equations} 式 · {adaptivePlan.archetype.fingerprint.tables} 表 ·{' '}
                {adaptivePlan.archetype.fingerprint.figures} 图
              </span>
            </div>
            <span className="xw-mono-meta">
              {adaptivePlan.source === 'ai' ? 'AI 已定制专属右栏' : '已自动匹配视图'}
            </span>
          </div>
          <p className="xw-pano-analogy">{adaptivePlan.archetype.beginner_analogy}</p>
          <div className="xw-pano-launchers">
            {onOpenAdaptiveTab && (
              <button
                type="button"
                className="btn-primary xw-pano-launch-btn"
                onClick={() => onOpenAdaptiveTab('context')}
              >
                <AdaptiveIcon name="compass" size={13.5} />
                <span>进入随读变身</span>
              </button>
            )}
            {onOpenAdaptiveTab &&
              adaptivePlan.recommended_tabs.slice(0, 3).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className="btn-ghost xw-pano-launch-btn"
                  onClick={() => onOpenAdaptiveTab(tab.id)}
                >
                  <AdaptiveIcon name={widgetIconName(tab.id)} size={13.5} />
                  <span>{tab.label}</span>
                </button>
              ))}
          </div>
        </section>
      )}

      {/* 1. 一句话「与我方向的关系」 */}
      <PersonaLine
        state={relevanceState}
        relevance={relevance}
        perspective={live.perspective}
        hasProfile={Boolean(activeProfileName)}
        onSwitchToProfile={() => live.setPerspective('profile')}
        onOpenProfile={onOpenProfile}
      />

      {/* 2. 章节阅读路线（上移至首屏下方，先指路再细读） */}
      <SectionHeatBar
        sections={structure?.sections ?? []}
        relevance={relevance}
        perspective={live.perspective}
        canSwitchPerspective={!live.isModelUnconfigured && Boolean(client?.getPaperCards)}
        onPerspectiveChange={live.setPerspective}
        onDrillDown={onDrillDown}
      />

      {/* 3. 核心原图 + 热区（编号角标不遮挡原图 + 放大灯箱） */}
      <FigureHero
        figure={heroFigure}
        abstractText={paper?.metadata.abstract ?? doc?.metadata.abstract}
        equations={structure?.equations ?? []}
        hotspotsState={hotspotsState}
        hotspotsContent={hotspotsContent}
        hotspotsError={hotspotsCard?.error?.message}
        onRetryHotspots={hotspotsKey ? () => void live.retryCard(hotspotsKey) : undefined}
        onDrillDown={onDrillDown}
        onOpenPdfPage={onOpenPdfPage}
        onNotify={onNotify}
      />

      {/* 4. 研究脉络：问题 · 方法 · 结果 · 局限 */}
      <BlueprintFlow
        structure={structure}
        state={blueprintState}
        blueprint={blueprint}
        errorMessage={live.cardsError?.message ?? blueprintCard?.error?.message}
        hasPreviousResult={Boolean(blueprintCard?.result)}
        slow={Boolean(live.slowCards.blueprint)}
        modelLabel={modelLabelOf(blueprintCard)}
        egressPlan={live.egressPlan}
        onRetry={() => void live.retryCard('blueprint')}
        onCancel={live.activeTaskIds.blueprint ? () => void live.cancelCard('blueprint') : undefined}
        onSwitchModelRetry={() => live.beginSwitchModelRetry('blueprint')}
        onOpenSettings={onOpenSettings}
        onDrillDown={onDrillDown}
        onNotify={onNotify}
      />

      {/* 5. 核心结论与实验对比 */}
      <ClaimEvidenceList
        structure={structure}
        state={claimsState}
        claimsContent={claims}
        errorMessage={live.cardsError?.message ?? claimsCard?.error?.message}
        hasPreviousResult={Boolean(claimsCard?.result)}
        slow={Boolean(live.slowCards.claims)}
        modelLabel={modelLabelOf(claimsCard)}
        egressPlan={live.egressPlan}
        onRetry={() => void live.retryCard('claims')}
        onCancel={live.activeTaskIds.claims ? () => void live.cancelCard('claims') : undefined}
        onSwitchModelRetry={() => live.beginSwitchModelRetry('claims')}
        onOpenSettings={onOpenSettings}
        onDrillDown={onDrillDown}
        onNotify={onNotify}
      />

      {/* 首次发送确认弹窗 */}
      <EgressConsentDialog
        open={live.consentOpen}
        plan={live.consentPlan}
        errorMessage={live.consentError}
        busy={live.consentBusy}
        onConfirm={() => void live.confirmEgressAndGenerate()}
        onRetryPlan={() => void live.retryFetchConsentPlan()}
        onClose={() => live.setConsentOpen(false)}
      />
    </main>
    </>
  )
}
