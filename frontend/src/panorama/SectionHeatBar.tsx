import { useMemo, useState } from 'react'
import type { RelevanceContent, SectionUnit } from '../api/v02Types'
import { formatSectionLabel, stripSectionNumber } from '../lib/sectionTree'

export interface SectionHeatBarProps {
  sections: SectionUnit[]
  relevance: Partial<RelevanceContent> | undefined
  perspective: 'profile' | 'generic'
  canSwitchPerspective?: boolean
  onPerspectiveChange?: (next: 'profile' | 'generic') => void
  onDrillDown: (blockId: string, originLabel: string) => void
}

const HEAT_LABEL: Record<'must' | 'skim' | 'skip' | 'unrated', string> = {
  must: '必读',
  skim: '略读',
  skip: '可跳',
  unrated: '未评估',
}

const HEAT_CLASS: Record<'must' | 'skim' | 'skip' | 'unrated', 'high' | 'mid' | 'low'> = {
  must: 'high',
  skim: 'mid',
  skip: 'low',
  unrated: 'low',
}

/**
 * 章节热力导航条（规格 §3.2、§3.5 & api-v02 §7.1）：
 * - 有画像（basis=profile）：天青标签「基于画像 · <档案名>」
 * - 无画像有 AI（basis=generic）：「通用 · 按本文要点分布」
 * - 无 AI / 模型未配置（basis=length 或无 relevance）：按篇幅中性灰，「未评估 · 按章节篇幅」
 * - 单元 reason.verification === 'unverified'：一律灰点线标「待核对」，不得按正常热度渲染
 */
const BOILERPLATE_SECTION_RE = /^(acknowledg(e)?ments?|references?|bibliography|ethics(\s+statement)?|risks\s+and\s+ethical\s+considerations|broader\s+impact|impact\s+statement|funding|conflicts?\s+of\s+interest)$/i

export function SectionHeatBar({
  sections,
  relevance,
  perspective,
  canSwitchPerspective = false,
  onPerspectiveChange,
  onDrillDown,
}: SectionHeatBarProps) {
  const [selectedHeatId, setSelectedHeatId] = useState<string | null>(null)
  const [showTrailing, setShowTrailing] = useState(false)

  const displaySections = useMemo(() => {
    const flagged = sections.filter((s) => s.heat_unit)
    return flagged.length > 0 ? flagged : sections
  }, [sections])

  const heatUnits = useMemo(() => {
    // 流式预览/异常上游可能把 units 写成非数组；这里只消费数组，避免 .find 崩溃。
    const units = Array.isArray(relevance?.units) ? relevance.units : []
    return displaySections.map((sec) => {
      const u = units.find((item) => item?.section_id === sec.section_id)
      const isUnverified = u?.reason?.verification === 'unverified'
      const level = isUnverified ? ('unrated' as const) : (u?.level ?? ('unrated' as const))
      const defaultReason =
        relevance?.basis === 'generic'
          ? '按本文要点在各章节的分布评估。'
          : '未评估：按章节篇幅分布显示，配置模型与研究画像后可给出针对性阅读理由。'
      const cleanTitle = stripSectionNumber(sec.title, sec.number).trim()
      const isBoilerplate = !sec.number && BOILERPLATE_SECTION_RE.test(cleanTitle) && level !== 'must'
      return {
        section: sec,
        cleanTitle,
        isBoilerplate,
        level,
        isUnverified,
        reason: u?.reason?.text ?? defaultReason,
        targetBlockId: u?.reason?.anchors?.[0] ?? sec.section_id,
      }
    })
  }, [displaySections, relevance])

  if (heatUnits.length === 0) return null

  const coreUnits = heatUnits.filter((u) => !u.isBoilerplate)
  const trailingUnits = heatUnits.filter((u) => u.isBoilerplate)
  const visibleUnits = showTrailing || coreUnits.length === 0 ? heatUnits : coreUnits

  const activeHeat =
    heatUnits.find((h) => h.section.section_id === selectedHeatId) ??
    coreUnits.find((h) => h.level === 'must') ??
    coreUnits[0] ??
    heatUnits[0]

  const basis = relevance?.basis ?? 'length'
  const basisLabel =
    basis === 'profile' && relevance?.profile_name
      ? `基于画像 · ${relevance.profile_name}`
      : basis === 'generic'
        ? '通用 · 按本文要点分布'
        : '未评估 · 按章节篇幅'
  const basisToneClass =
    basis === 'profile' ? 'persona' : basis === 'generic' ? 'fact' : 'unverified'

  return (
    <section className="section-block heatmap-sticky" aria-label="章节热力导航条" data-testid="section-heat-bar">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          <h2>章节阅读路线</h2>
          <span className="heatmap-sub-hint">悬停看理由 · 点击直达精读</span>
        </div>
        {canSwitchPerspective && onPerspectiveChange && (
          <div className="segmented" role="tablist" aria-label="热力条视角切换">
            <button
              type="button"
              role="tab"
              aria-selected={perspective === 'profile'}
              className="segmented-item"
              onClick={() => onPerspectiveChange('profile')}
            >
              基于画像
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={perspective === 'generic'}
              className="segmented-item"
              onClick={() => onPerspectiveChange('generic')}
            >
              通用视角
            </button>
          </div>
        )}
      </div>

      <div className="heatmap-wrap">
        <div className="heatmap-legend">
          <span className={`encoding-label ${basisToneClass}`} style={{ margin: 0 }} data-testid="heatbar-basis-label">
            {basisLabel}
          </span>
          <div className="legend-items">
            <span className="legend-swatch">
              <span className="swatch-box" style={{ backgroundColor: 'var(--heat-high-bg)' }} />
              必读
            </span>
            <span className="legend-swatch">
              <span className="swatch-box" style={{ backgroundColor: 'var(--heat-mid-bg)' }} />
              略读
            </span>
            <span className="legend-swatch">
              <span className="swatch-box" style={{ backgroundColor: 'var(--heat-low-bg)' }} />
              可跳 / 未评估
            </span>
          </div>
        </div>

        <div className="heatmap-bar-scroll">
          <div className="heatmap-bar" role="list">
            {visibleUnits.map((unit) => {
              const weight = Math.max(1, Math.min(3.2, Math.sqrt(Math.max(80, unit.section.word_count) / 160)))
              const isSelected = activeHeat?.section.section_id === unit.section.section_id
              return (
                <button
                  key={unit.section.section_id}
                  type="button"
                  role="listitem"
                  className={`heat-seg ${unit.isUnverified ? 'unverified' : HEAT_CLASS[unit.level]}${isSelected ? ' is-selected' : ''}`}
                  data-testid={`heat-seg-${unit.section.section_id}`}
                  data-level={unit.isUnverified ? 'unverified' : unit.level}
                  style={{ flexGrow: weight }}
                  title={`${formatSectionLabel(unit.section)}：${unit.reason}`}
                  onMouseEnter={() => setSelectedHeatId(unit.section.section_id)}
                  onFocus={() => setSelectedHeatId(unit.section.section_id)}
                  onClick={() =>
                    onDrillDown(
                      unit.targetBlockId,
                      `章节热力 · ${unit.section.number ? `§${unit.section.number}` : unit.section.title}`,
                    )
                  }
                >
                  <span className="heat-code">
                    {unit.section.number ? `§${unit.section.number} · ` : ''}
                    {unit.isUnverified ? '待核对' : HEAT_LABEL[unit.level]}
                  </span>
                  <span className="heat-title">{unit.cleanTitle}</span>
                </button>
              )
            })}
            {trailingUnits.length > 0 && (
              <button
                type="button"
                className="heat-seg heat-seg-trailing"
                onClick={() => setShowTrailing((v) => !v)}
                aria-expanded={showTrailing}
              >
                <span className="heat-code">{showTrailing ? '收起尾节' : `+${trailingUnits.length} 尾节`}</span>
                <span className="heat-title">{showTrailing ? '隐藏致谢/文献' : '致谢与文献'}</span>
              </button>
            )}
          </div>
        </div>

        {activeHeat && (
          <div
            className={`heat-preview${activeHeat.isUnverified ? ' unverified' : ''}`}
            data-testid="heatbar-preview"
          >
            {activeHeat.isUnverified && (
              <span className="encoding-label unverified" style={{ marginRight: 6, marginBottom: 0 }}>
                待核对 ·
              </span>
            )}
            <strong>
              {formatSectionLabel(activeHeat.section)}
              {activeHeat.section.page ? ` (p.${activeHeat.section.page})` : ''}：
            </strong>
            {activeHeat.reason}
          </div>
        )}
      </div>
    </section>
  )
}
