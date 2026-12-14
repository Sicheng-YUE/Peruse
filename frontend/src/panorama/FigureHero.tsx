import React, { useEffect, useMemo, useRef, useState } from 'react'
import type {
  CardLifecycleState,
  Equation,
  Figure,
  HotspotModule,
  HotspotsContent,
} from '../api/v02Types'
import { CitationChip } from '../components/CitationChip'
import { Icon } from '../components/Icon'
import { MathView } from '../guide/Math'
import { perfCacheOfResources, perfEndAfterPaint } from '../lib/perf'
import { mapNormalizedRegionToCss } from './geometry'

export interface HotspotLayerProps {
  modules: HotspotModule[]
  activeId: string | null
  visible: boolean
  onSelect: (id: string) => void
}

/**
 * 热区叠加层（api-v02 §4 & 规格 §3.5、§4.6）：
 * - 坐标统一为相对 Figure.crop.region 的归一化坐标 [0,1]，前端只做线性映射
 * - unverified 一律灰点线，不显示为事实实线或创新橙
 * - 方向键仅移动 DOM 焦点，Enter/Space/点击选中并打开详情（焦点与选中分离）
 * - 窄屏（<=640px）图上只显示紧凑编号徽标，避免长标题互相遮挡原图
 */
export function HotspotLayer({ modules, activeId, visible, onSelect }: HotspotLayerProps) {
  const hotspotRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [focusedId, setFocusedId] = useState<string | null>(null)

  const positioned = useMemo(
    () => modules.filter((m) => m.geometry === 'labels' && m.region !== null),
    [modules],
  )

  if (!visible || positioned.length === 0) return null

  const tabTargetId =
    (focusedId && positioned.some((m) => m.id === focusedId) ? focusedId : null) ??
    (activeId && positioned.some((m) => m.id === activeId) ? activeId : null) ??
    positioned[0]?.id ??
    null

  const handleKeyDown = (idx: number, e: React.KeyboardEvent) => {
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % positioned.length
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + positioned.length) % positioned.length
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onSelect(positioned[idx].id)
      return
    }
    if (nextIdx !== null) {
      e.preventDefault()
      const next = positioned[nextIdx]
      setFocusedId(next.id)
      hotspotRefs.current[nextIdx]?.focus()
    }
  }

  return (
    <div className="hotspot-overlay" data-testid="hotspot-layer">
      {positioned.map((hs, idx) => {
        const box = mapNormalizedRegionToCss(hs.region!)
        const isUnverified = hs.summary?.verification === 'unverified'
        const isInnovation = !isUnverified && hs.summary?.emphasis === 'innovation'
        const isActive = activeId === hs.id
        return (
          <button
            key={hs.id}
            ref={(el) => {
              hotspotRefs.current[idx] = el
            }}
            type="button"
            tabIndex={tabTargetId === hs.id ? 0 : -1}
            className={`hotspot-box${isUnverified ? ' unverified' : isInnovation ? ' innovation' : ''}${isActive ? ' active' : ''}`}
            data-testid={`hotspot-box-${hs.id}`}
            style={{
              left: box.left,
              top: box.top,
              width: box.width,
              height: box.height,
            }}
            onFocus={() => setFocusedId(hs.id)}
            onClick={() => onSelect(hs.id)}
            onKeyDown={(e) => handleKeyDown(idx, e)}
            title={`${idx + 1}. ${hs.title}${isUnverified ? '（待核对）' : ''}`}
            aria-label={`查看模块 ${idx + 1}：${hs.title}${isUnverified ? '（待核对）' : ''}`}
            aria-pressed={isActive}
          >
            <span className="hotspot-index" aria-hidden="true">
              {idx + 1}
            </span>
          </button>
        )
      })}
    </div>
  )
}

export interface HotspotPopoverProps {
  module: HotspotModule
  equations: Equation[]
  isLoading?: boolean
  onDrillDown: (blockId: string, originLabel: string) => void
  onNotify: (msg: string) => void
}

export function HotspotPopover({
  module,
  equations,
  isLoading = false,
  onDrillDown,
  onNotify,
}: HotspotPopoverProps) {
  const summary = module.summary
  const isUnverified = summary?.verification === 'unverified'
  const isInnovation = !isUnverified && summary?.emphasis === 'innovation'
  const anchor = summary?.anchors?.[0]
  const equationIds = Array.isArray(module.equation_ids) ? module.equation_ids : []
  const matchedEq = equationIds
    .map((id) => equations.find((eq) => eq.equation_id === id))
    .find((eq): eq is Equation => Boolean(eq))

  return (
    <div
      className={`hotspot-inspector${isUnverified ? ' unverified' : ''}`}
      data-testid="hotspot-popover"
    >
      <div>
        <div
          className={`encoding-label ${
            isUnverified ? 'unverified' : isInnovation ? 'caution' : 'fact'
          }`}
        >
          {isUnverified
            ? '待核对模块'
            : isInnovation
              ? '关键创新模块'
              : '论文事实模块'}
          {module.module_node_id ? ` · ${module.module_node_id}` : ''}
        </div>
        <h3>{module.title}</h3>
        {summary?.emphasis_reason && isInnovation && (
          <p style={{ fontSize: 14, color: 'var(--warn-text)', marginBottom: 6 }}>
            {summary.emphasis_reason}
          </p>
        )}
        {isLoading ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '8px 0 12px' }}>
            <div className="skeleton-line" style={{ width: '92%' }} />
            <div className="skeleton-line" style={{ width: '74%' }} />
          </div>
        ) : (
          <p>{summary?.text}</p>
        )}
        {anchor && !isUnverified ? (
          <button
            type="button"
            className="btn-primary"
            onClick={() => onDrillDown(anchor, `全景热区 · ${module.title}`)}
          >
            进入精读定位原文
            <Icon name="arrow-right" size={15} />
          </button>
        ) : (
          <CitationChip
            label="原文锚点待核对"
            verification="unverified"
            onUnverifiedClick={() => onNotify('该热区模块暂无可核对的原文锚点，已标记为待核对')}
          />
        )}
      </div>

      <div className="io-grid">
        {module.inputs && (
          <div className="io-row">
            <span className="io-key">输入</span>
            <span>{module.inputs}</span>
          </div>
        )}
        {module.outputs && (
          <div className="io-row">
            <span className="io-key">输出</span>
            <span>{module.outputs}</span>
          </div>
        )}
        {matchedEq && (
          <div className="formula-box" style={{ marginTop: 4, overflowX: 'auto' }}>
            {matchedEq.latex ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <MathView tex={matchedEq.latex} display />
                </div>
                {matchedEq.number && (
                  <span style={{ color: 'var(--fg-muted)', fontSize: 13, flexShrink: 0 }}>{matchedEq.number}</span>
                )}
              </div>
            ) : matchedEq.crop ? (
              <img
                src={matchedEq.crop.url}
                alt={`公式 ${matchedEq.number ?? matchedEq.equation_id}`}
                style={{ maxWidth: '100%', height: 'auto', display: 'block' }}
              />
            ) : (
              <span>{matchedEq.number ?? matchedEq.equation_id}</span>
            )}
          </div>
        )}
        {!matchedEq && equationIds[0] && (
          <div className="formula-box" style={{ marginTop: 4 }}>
            {equationIds[0]}
          </div>
        )}
      </div>
    </div>
  )
}

export interface FigureHeroProps {
  figure: Figure | null
  abstractText?: string | null
  equations: Equation[]
  hotspotsState: CardLifecycleState
  hotspotsContent: Partial<HotspotsContent> | undefined
  hotspotsError?: string | null
  onRetryHotspots?: () => void
  onDrillDown: (blockId: string, originLabel: string) => void
  onOpenPdfPage?: (page: number) => void
  onNotify: (msg: string) => void
}

/**
 * 核心原图与热区容器（规格 §3.2、§3.5、§6.2）：
 * - 无图论文：替换为论文摘要块
 * - 无裁图（DOCX/无坐标）：显示图注文字和「在 PDF 中查看」
 * - 正常裁图：白底图框（暗色下保持白底），热区生成中/失败/未配置时原图照常可读
 * - 纯净原图模式：隐藏热区叠加与下方模块详情，保持纯净浏览
 * - 无几何（geometry=none）：热区退化为图下方的模块芯片列表
 * - 窄屏（<=640px）：图上仅展示紧凑编号，配合图下可键盘访问的编号模块列表
 */
export function FigureHero({
  figure,
  abstractText,
  equations,
  hotspotsState,
  hotspotsContent,
  hotspotsError,
  onRetryHotspots,
  onDrillDown,
  onOpenPdfPage,
  onNotify,
}: FigureHeroProps) {
  const [selectedHotspotId, setSelectedHotspotId] = useState<string | null>(null)
  const [showHotspots, setShowHotspots] = useState<boolean>(true)
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false)
  // 裁图地址存在但加载失败（404、损坏）：按「无裁图」降级，显示图注与「在 PDF 中查看 p.N」（§6.2）
  const [brokenCropUrl, setBrokenCropUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!lightboxOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightboxOpen])

  // 没有裁图可等（DOCX / 无坐标）：图注与骨架已绘制即可读
  // figure 为空表示结构还没就绪（加载骨架），不是「没有裁图」，此时不能结束打点
  const waitingForCrop = !figure || Boolean(figure.crop)
  useEffect(() => {
    if (waitingForCrop) return
    return perfEndAfterPaint('first-readable', { view: 'panorama', cache: 'warm', crop: 'none' })
  }, [waitingForCrop])

  // 流式预览/异常上游可能把 modules 写成对象或半截数组；只消费数组，避免 .filter 崩溃。
  const modules = useMemo(() => {
    const raw = hotspotsContent?.modules
    return Array.isArray(raw) ? raw.filter((m) => Boolean(m && typeof m === 'object')) : []
  }, [hotspotsContent])
  const positionedModules = useMemo(
    () => modules.filter((m) => m.geometry === 'labels' && m.region !== null && Boolean(m.summary)),
    [modules],
  )
  const chipModules = useMemo(
    () => modules.filter((m) => m.geometry === 'none' || m.region === null),
    [modules],
  )

  const activeHotspot = useMemo(() => {
    if (modules.length === 0) return null
    const found = modules.find((m) => m.id === selectedHotspotId)
    if (found) return found
    return (
      modules.find(
        (m) => m.summary?.verification !== 'unverified' && m.summary?.emphasis === 'innovation',
      ) ??
      modules[0] ??
      null
    )
  }, [modules, selectedHotspotId])

  // 无图论文降级：此区域换成摘要块（spec §3.2）
  if (!figure) {
    return (
      <section className="figure-stage" aria-label="论文摘要" data-testid="figure-hero-abstract">
        <div className="stage-header">
          <h2>论文摘要（本文无核心插图）</h2>
        </div>
        <div className="block-fact">
          <p style={{ margin: 0, fontSize: 15, color: 'var(--fg-primary)' }}>
            {abstractText ?? '本文档未解析出插图，可直接浏览下方四段骨架、宣称证据与章节热力导航。'}
          </p>
        </div>
      </section>
    )
  }

  const cropOk = Boolean(figure.crop && brokenCropUrl !== figure.crop.url)
  const isRunning = hotspotsState === 'running' || hotspotsState === 'queued'
  const hasOverlayHotspots = positionedModules.length > 0
  const hotspotsAvailable = hotspotsState !== 'failed' && hotspotsState !== 'unavailable'

  return (
    <section className="figure-stage" aria-label="论文方法总览原图" data-testid="figure-hero">
      <div className="stage-header">
        <h2>
          方法总览原图（{figure.label ?? figure.figure_id}
          {figure.page ? ` · p.${figure.page}` : ''}）
        </h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
          {(hasOverlayHotspots || isRunning) && (
            <div className="segmented" role="tablist" aria-label="热区标注显示">
              <button
                type="button"
                role="tab"
                aria-selected={showHotspots}
                className="segmented-item"
                onClick={() => setShowHotspots(true)}
                disabled={isRunning}
              >
                {isRunning ? '热区生成中' : '显示热区'}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!showHotspots}
                className="segmented-item"
                onClick={() => setShowHotspots(false)}
              >
                纯净原图
              </button>
            </div>
          )}

          {hotspotsState === 'failed' && onRetryHotspots && (
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '4px 10px' }}
              onClick={onRetryHotspots}
              title={hotspotsError ?? '热区生成失败，原图不受影响'}
            >
              <Icon name="retry" size={14} />
              重试热区
            </button>
          )}

          {cropOk && (
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '4px 10px' }}
              onClick={() => setLightboxOpen(true)}
              aria-label="放大查看原图"
              title="放大查看清晰原图"
            >
              <Icon name="expand" size={14} />
              <span>放大</span>
            </button>
          )}

          {figure.caption_block_id ? (
            <CitationChip
              label={`在原文中查看${figure.page ? ` p.${figure.page}` : ''}`}
              verification="verified"
              onClick={() => onDrillDown(figure.caption_block_id!, `全景 · ${figure.label ?? '核心原图'}`)}
            />
          ) : figure.page && onOpenPdfPage ? (
            <CitationChip
              label={`在 PDF 中查看 p.${figure.page}`}
              verification="anchored"
              onClick={() => onOpenPdfPage(figure.page!)}
            />
          ) : null}
        </div>
      </div>

      <div className="figure-canvas" data-testid="figure-canvas">
        {cropOk && figure.crop ? (
          <img
            src={figure.crop.url}
            alt={figure.caption ?? figure.label ?? '核心原图'}
            data-testid="figure-hero-img"
            onDoubleClick={() => setLightboxOpen(true)}
            onLoad={() => {
              // §6.1「首个可读画面」：原图实际加载完成才算可读；用资源计时区分缓存命中与冷（首次生成裁图）
              const url = figure.crop!.url
              perfEndAfterPaint('first-readable', { view: 'panorama', cache: perfCacheOfResources((n) => n.includes(url.split('?')[0])) })
            }}
            onError={() => {
              setBrokenCropUrl(figure.crop!.url)
              perfEndAfterPaint('first-readable', { view: 'panorama', cache: 'cold', crop: 'failed' })
            }}
          />
        ) : (
          <div className="figure-no-crop" data-testid="figure-no-crop">
            <p style={{ margin: '0 0 10px', color: 'var(--fg-secondary)', fontSize: 15 }}>
              {figure.caption ?? '当前文档缺少该图的页面坐标，暂无法生成裁图预览。'}
            </p>
            {figure.crop && !cropOk && (
              <p role="status" style={{ margin: '0 0 10px', color: 'var(--fg-muted)', fontSize: 14 }}>
                裁图加载失败，已改为显示图注。
              </p>
            )}
            {figure.page && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  // 按钮文案是「在 PDF 中查看 p.N」：有无图注块都进入 PDF 模式并打开第 N 页
                  if (onOpenPdfPage) onOpenPdfPage(figure.page!)
                  else if (figure.caption_block_id) onDrillDown(figure.caption_block_id, `全景 · ${figure.label ?? '核心原图'}`)
                }}
              >
                在 PDF 中查看 p.{figure.page}
              </button>
            )}
          </div>
        )}

        {cropOk && (
          <HotspotLayer
            modules={positionedModules}
            activeId={activeHotspot?.id ?? null}
            visible={showHotspots && hotspotsAvailable}
            onSelect={setSelectedHotspotId}
          />
        )}
      </div>

      {figure.caption && cropOk && (
        <p className="figure-caption-line">
          <strong>{figure.label ?? figure.figure_id}：</strong>
          {figure.caption}
        </p>
      )}

      {/* 全端编号模块列表：与图上序号角标双向对应，彻底避免大块标签遮挡原图 */}
      {positionedModules.length > 0 && showHotspots && hotspotsAvailable && (
        <div
          className="hotspot-mobile-list hotspot-indexed-list"
          role="group"
          aria-label="原图模块列表"
          data-testid="hotspot-mobile-list"
        >
          {positionedModules.map((mod, idx) => {
            const isUnverified = mod.summary?.verification === 'unverified'
            const isInnovation = !isUnverified && mod.summary?.emphasis === 'innovation'
            const isActive = activeHotspot?.id === mod.id
            return (
              <button
                key={mod.id}
                type="button"
                className={`hotspot-chip${isActive ? ' active' : ''}${isUnverified ? ' unverified' : isInnovation ? ' innovation' : ''}`}
                aria-pressed={isActive}
                onClick={() => setSelectedHotspotId(mod.id)}
              >
                <span className="hotspot-chip-num">{idx + 1}</span>
                <span>{mod.title}</span>
              </button>
            )
          })}
        </div>
      )}

      {/* 无几何（geometry=none）退化为图下方模块芯片列表（规格 §3.2 & §6.2） */}
      {chipModules.length > 0 && showHotspots && hotspotsAvailable && (
        <div className="hotspot-chip-bar" role="group" aria-label="图内模块芯片" data-testid="hotspot-chips">
          <span className="hotspot-chip-hint">图内无可定位文字标签，已切换为模块芯片：</span>
          {chipModules.map((mod) => {
            const isUnverified = mod.summary?.verification === 'unverified'
            const isInnovation = !isUnverified && mod.summary?.emphasis === 'innovation'
            const isActive = activeHotspot?.id === mod.id
            return (
              <button
                key={mod.id}
                type="button"
                data-testid={`hotspot-chip-${mod.id}`}
                className={`hotspot-chip${isActive ? ' active' : ''}${isUnverified ? ' unverified' : isInnovation ? ' innovation' : ''}`}
                aria-pressed={isActive}
                onClick={() => setSelectedHotspotId(mod.id)}
              >
                {isUnverified ? `待核对 · ${mod.title}` : mod.title}
              </button>
            )
          })}
        </div>
      )}

      {activeHotspot && showHotspots && hotspotsAvailable && (
        <HotspotPopover
          module={activeHotspot}
          equations={equations}
          isLoading={isRunning && !activeHotspot.summary?.text}
          onDrillDown={onDrillDown}
          onNotify={onNotify}
        />
      )}

      {lightboxOpen && cropOk && figure.crop && (
        <div
          className="figure-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${figure.label ?? '核心原图'} 大图查看`}
          onClick={() => setLightboxOpen(false)}
        >
          <div className="figure-lightbox-content" onClick={(e) => e.stopPropagation()}>
            <div className="figure-lightbox-bar">
              <span>
                {figure.label ?? figure.figure_id}
                {figure.page ? ` · p.${figure.page}` : ''}
              </span>
              <button
                type="button"
                className="icon-btn icon-btn-square"
                onClick={() => setLightboxOpen(false)}
                aria-label="关闭放大视图"
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="figure-lightbox-scroll">
              <img src={figure.crop.url} alt={figure.caption ?? figure.label ?? '核心原图'} />
            </div>
            {figure.caption && <p className="figure-lightbox-caption">{figure.caption}</p>}
          </div>
        </div>
      )}
    </section>
  )
}
