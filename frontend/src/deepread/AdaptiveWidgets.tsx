import { useEffect, useState } from 'react'
import type {
  AblationLabPayload,
  ClinicalCohortPayload,
  EquationLabPayload,
  FailureAnatomyPayload,
  MetricGapPayload,
  SlopeChartPayload,
  TaxonomyDebatePayload,
} from '../api/adaptiveTypes'
import type { PaperBlock } from '../api/types'
import { AdaptiveIcon } from '../components/AdaptiveIcon'
import { MathView } from '../guide/Math'
import { isBlockValid } from './layout'

interface JumpHelperProps {
  blocksById: Map<string, PaperBlock>
  onJumpToBlock: (blockId: string, originLabel: string) => void
}

function sanitizeDisplayTex(raw: string): string {
  let s = (raw ?? '').trim()
  if (!s.includes('\\begin{')) {
    s = s.replace(/\s*&\s*&\s*\(\s*\d+\s*\)\s*$/g, '')
    s = s.replace(/\s*&\s*=/g, ' =')
    s = s.replace(/&/g, ' ')
  }
  return s.replace(/\s{2,}/g, ' ').trim()
}

function JumpAnchorButton({
  blockId,
  label,
  origin,
  blocksById,
  onJumpToBlock,
}: {
  blockId?: string
  label?: string
  origin: string
  blocksById: Map<string, PaperBlock>
  onJumpToBlock: (blockId: string, originLabel: string) => void
}) {
  if (!blockId || !isBlockValid(blockId, blocksById)) return null
  return (
    <button
      type="button"
      className="xw-ghost-link"
      onClick={(e) => {
        e.stopPropagation()
        onJumpToBlock(blockId, origin)
      }}
    >
      <AdaptiveIcon name="pin" size={12} />
      <span>{label ?? '定位原文'}</span>
    </button>
  )
}

/* ============================================================================
 * 1. 公式解剖台（EquationLabWidget — Editorial Monograph）
 * ========================================================================== */
export function EquationLabWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: EquationLabPayload } & JumpHelperProps) {
  const [eqIdx, setEqIdx] = useState(0)
  const eq = data.equations[eqIdx] ?? data.equations[0]
  const [tokIdx, setTokIdx] = useState(0)
  const [sliderVal, setSliderVal] = useState(eq?.slider?.default ?? 2048)

  useEffect(() => {
    if (!eq) return
    const hl = eq.tokens.findIndex((t) => t.highlight)
    setTokIdx(hl >= 0 ? hl : 0)
    if (eq.slider) setSliderVal(eq.slider.default)
  }, [eq?.equation_id])

  if (!eq) {
    return <div className="xw-empty-card">本篇正文暂未提取到需要逐项解剖的核心数学公式。</div>
  }

  const activeTok = eq.tokens[tokIdx] ?? eq.tokens[0]
  const memMB = ((sliderVal * sliderVal * 2) / (1024 * 1024)).toFixed(1)
  const flopsM = ((sliderVal * sliderVal * 64) / 1e6).toFixed(1)

  return (
    <section className="xw-widget" data-testid="widget-equation-lab">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot" />
          FORMULA ANATOMY · {eq.page ? `P.${eq.page}` : `EQ.${eqIdx + 1}`}
        </span>
        <JumpAnchorButton
          blockId={eq.anchor_block_id}
          label={eq.page ? `p.${eq.page} 原文` : '定位公式'}
          origin={`公式解剖 · ${eq.title}`}
          blocksById={blocksById}
          onJumpToBlock={onJumpToBlock}
        />
      </div>

      {data.equations.length > 1 && (
        <div className="xw-pill-row" role="tablist" aria-label="选择要解剖的公式">
          {data.equations.map((item, i) => (
            <button
              key={item.equation_id}
              type="button"
              role="tab"
              aria-selected={i === eqIdx}
              className={`xw-pill-btn${i === eqIdx ? ' active' : ''}`}
              onClick={() => setEqIdx(i)}
            >
              0{i + 1} · {item.title.slice(0, 14)}
            </button>
          ))}
        </div>
      )}

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{eq.beginner_analogy}</h3>
        <div className="xw-editorial-meta">{eq.title}</div>
      </div>

      {/* 原文公式轨道 */}
      <div className="xw-eq-rail">
        <MathView tex={sanitizeDisplayTex(eq.latex)} display />
      </div>

      {/* 可点击公式零件 */}
      {eq.tokens.length > 0 && (
        <div className="xw-sub-block">
          <div className="xw-sub-label">点击拆解公式零件（暖色标注为关键巧思）</div>
          <div className="xw-token-strip">
            {eq.tokens.map((tk, idx) => (
              <button
                key={`${eq.equation_id}-tk-${idx}`}
                type="button"
                className={`xw-eq-tok${idx === tokIdx ? ' active' : ''}${tk.highlight ? ' signal' : ''}`}
                onClick={() => setTokIdx(idx)}
              >
                {tk.token}
              </button>
            ))}
          </div>
          {activeTok && (
            <div className={`xw-note-line${activeTok.highlight ? ' signal' : ''}`}>
              <div className="xw-note-head">
                <strong className="xw-note-title">{activeTok.role}</strong>
                {activeTok.shape && <span className="xw-mono-meta">{activeTok.shape}</span>}
              </div>
              <p className="xw-note-body">{activeTok.plain}</p>
            </div>
          )}
        </div>
      )}

      {/* 张量/数据维度流 */}
      {eq.shape_flow.length > 0 && (
        <>
          <hr className="xw-hairline" />
          <div className="xw-sub-block">
            <div className="xw-sub-label">维度流向</div>
            <div className="xw-shape-flow">
              {eq.shape_flow.map((step, i) => (
                <span key={i} className="xw-shape-step-wrap">
                  <span className={`xw-shape-box${i === tokIdx % eq.shape_flow.length ? ' active' : ''}`}>{step}</span>
                  {i < eq.shape_flow.length - 1 && <span className="xw-arrow">→</span>}
                </span>
              ))}
            </div>
          </div>
        </>
      )}

      {/* 直觉实验滑块 */}
      {eq.slider && (
        <>
          <hr className="xw-hairline" />
          <div className="xw-slider-panel">
            <div className="xw-slider-head">
              <span>{eq.slider.label}</span>
              <span className="xw-mono-val">
                {eq.slider.param_name} = {sliderVal}
              </span>
            </div>
            <input
              type="range"
              min={eq.slider.min}
              max={eq.slider.max}
              step={eq.slider.step}
              value={sliderVal}
              onChange={(e) => setSliderVal(Number(e.target.value))}
            />
            <div className="xw-metric-pair">
              <div className="xw-metric-cell">
                <span className="xw-metric-k">单头注意力矩阵显存 (FP16)</span>
                <span className="xw-metric-v signal">{memMB} MB</span>
              </div>
              <div className="xw-metric-cell">
                <span className="xw-metric-k">点积计算量 O(L²d)</span>
                <span className="xw-metric-v">{flopsM}M FLOPs</span>
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  )
}

/* ============================================================================
 * 2. 能力落差哑铃图（MetricGapWidget — Monochrome Ink + Single Signal）
 * ========================================================================== */
export function MetricGapWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: MetricGapPayload } & JumpHelperProps) {
  const [selectedIdx, setSelectedIdx] = useState(0)
  const rows = data.rows
  if (!rows.length) {
    return <div className="xw-empty-card">暂未检测到适合哑铃图展示的双指标对比数据。</div>
  }

  const rawMax = Math.max(...rows.flatMap((r) => [r.metric_a, r.metric_b]))
  const isUnitInterval = rawMax <= 1.05
  const maxVal = isUnitInterval ? 1 : Math.max(100, rawMax)
  const y0 = 24
  const step = 36
  const xLeft = 136
  const xW = 285
  const xOf = (v: number) => xLeft + (Math.max(0, v) / maxVal) * xW
  const svgH = y0 + rows.length * step + 22
  const activeRow = rows[selectedIdx] ?? rows[0]
  const unit = data.unit ?? ''
  const fmtTick = (val: number) => (isUnitInterval ? val.toFixed(2) : `${Math.round(val)}${unit}`)
  const fmtGap = (a: number, b: number) => {
    const d = a - b
    const abs = isUnitInterval ? Math.abs(d).toFixed(2) : Math.abs(d).toFixed(1)
    return d >= 0 ? `-${abs}` : `+${abs}`
  }

  return (
    <section className="xw-widget" data-testid="widget-metric-gap">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot" />
          BOTTLENECK DUMBBELL
        </span>
        <JumpAnchorButton
          blockId={data.anchor_block_id}
          label="查看原表"
          origin="指标落差图"
          blocksById={blocksById}
          onJumpToBlock={onJumpToBlock}
        />
      </div>

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{data.headline}</h3>
        {data.beginner_tip && <p className="xw-editorial-sub">{data.beginner_tip}</p>}
      </div>

      <div className="xw-svg-surface">
        <div className="xw-legend-minimal">
          <span>
            <i className="xw-dot" style={{ background: 'var(--fg-secondary)' }} />
            {data.metric_a_label}
          </span>
          <span>
            <i className="xw-dot" style={{ background: 'var(--warn-accent)' }} />
            {data.metric_b_label}
          </span>
        </div>
        <svg viewBox={`0 0 495 ${svgH}`} role="img" aria-label={data.headline}>
          {[0, 25, 50, 75, 100].map((t) => {
            const val = (t / 100) * maxVal
            return (
              <g key={t}>
                <line
                  x1={xOf(val)}
                  y1={8}
                  x2={xOf(val)}
                  y2={svgH - 22}
                  stroke="var(--border-default)"
                  strokeDasharray="2 3"
                />
                <text
                  x={xOf(val)}
                  y={svgH - 6}
                  textAnchor="middle"
                  fontSize="10.5"
                  fontFamily="var(--font-mono)"
                  fill="var(--fg-muted)"
                >
                  {fmtTick(val)}
                </text>
              </g>
            )
          })}
          {rows.map((r, i) => {
            const y = y0 + i * step + 6
            const isSel = i === selectedIdx
            const lo = Math.min(r.metric_a, r.metric_b)
            const hi = Math.max(r.metric_a, r.metric_b)
            const bigGap = Math.abs(r.metric_a - r.metric_b) >= (isUnitInterval ? 0.25 : 25)
            const gapStr = fmtGap(r.metric_a, r.metric_b)
            return (
              <g
                key={`${r.name}-${i}`}
                style={{ cursor: 'pointer' }}
                onClick={() => setSelectedIdx(i)}
              >
                {isSel && (
                  <rect
                    x={2}
                    y={y - 15}
                    width={490}
                    height={30}
                    rx={5}
                    fill="var(--brand-tint)"
                  />
                )}
                <text
                  x={xLeft - 10}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="11.5"
                  fontWeight={isSel ? 600 : 400}
                  fill={isSel ? 'var(--fg-primary)' : 'var(--fg-secondary)'}
                >
                  {r.name.length > 17 ? `${r.name.slice(0, 16)}…` : r.name}
                </text>
                <line
                  x1={xOf(lo)}
                  y1={y}
                  x2={xOf(hi)}
                  y2={y}
                  stroke={bigGap ? 'var(--warn-accent)' : 'var(--fg-muted)'}
                  strokeWidth={bigGap || isSel ? 2.2 : 1.5}
                  strokeOpacity={bigGap ? 0.85 : 0.45}
                />
                <circle cx={xOf(r.metric_a)} cy={y} r={isSel ? 5 : 4.2} fill="var(--fg-secondary)" />
                <circle
                  cx={xOf(r.metric_b)}
                  cy={y}
                  r={isSel ? 5.6 : 4.6}
                  fill={bigGap || isSel ? 'var(--warn-accent)' : 'var(--brand-primary)'}
                />
                <text
                  x={Math.min(xOf(hi) + 9, 434)}
                  y={y + 4}
                  fontSize="10.5"
                  fontFamily="var(--font-mono)"
                  fontWeight={bigGap || isSel ? 600 : 400}
                  fill={bigGap ? 'var(--warn-text)' : 'var(--fg-muted)'}
                >
                  {gapStr}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {activeRow && (
        <div className="xw-note-line signal">
          <div className="xw-note-head">
            <strong className="xw-note-title">{activeRow.name}</strong>
            <span className="xw-mono-meta">
              {activeRow.metric_a}
              {unit} → {activeRow.metric_b}
              {unit}
            </span>
          </div>
          {activeRow.note && <p className="xw-note-body">{activeRow.note}</p>}
        </div>
      )}

      <div className="xw-action-foot">
        <span>{data.source_label ? `来源：${data.source_label}` : '点击图表任意行切换细节'}</span>
        <JumpAnchorButton
          blockId={activeRow?.anchor_block_id || data.anchor_block_id}
          label="定位数据"
          origin={`指标落差 · ${activeRow?.name ?? ''}`}
          blocksById={blocksById}
          onJumpToBlock={onJumpToBlock}
        />
      </div>
    </section>
  )
}

/* ============================================================================
 * 3. 退化/分层坡度图（SlopeChartWidget）
 * ========================================================================== */
export function SlopeChartWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: SlopeChartPayload } & JumpHelperProps) {
  const [focusIdx, setFocusIdx] = useState<number | null>(null)
  const series = data.series
  if (!series.length) {
    return <div className="xw-empty-card">暂未检测到多难度/多阶段走势对比数据。</div>
  }

  const maxV = Math.max(85, ...series.flatMap((s) => s.values)) * 1.08
  const xs = [44, 184, 324]
  const yOf = (v: number) => 168 - (Math.max(0, v) / maxV) * 138

  const sortedEnd = series
    .map((s, idx) => ({ idx, rawY: yOf(s.values[2]) }))
    .sort((a, b) => a.rawY - b.rawY)
  const labelY = new Map<number, number>()
  let lastY = -999
  for (const item of sortedEnd) {
    const y = Math.max(item.rawY, lastY + 17)
    labelY.set(item.idx, y)
    lastY = y
  }

  const palette = [
    'var(--warn-accent)',
    'var(--brand-primary)',
    'var(--fg-secondary)',
    'var(--fg-muted)',
    'var(--fg-muted)',
  ]

  return (
    <section className="xw-widget" data-testid="widget-slope-chart">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot" />
          DEGRADATION SLOPE
        </span>
        <JumpAnchorButton
          blockId={data.anchor_block_id}
          label="查看原表"
          origin="走势坡度图"
          blocksById={blocksById}
          onJumpToBlock={onJumpToBlock}
        />
      </div>

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{data.headline}</h3>
        {data.beginner_tip && <p className="xw-editorial-sub">{data.beginner_tip}</p>}
      </div>

      <div className="xw-svg-surface">
        <svg viewBox="0 0 500 202" role="img" aria-label={data.headline}>
          {data.stages.map((lbl, idx) => (
            <g key={lbl}>
              <line x1={xs[idx]} y1={16} x2={xs[idx]} y2={174} stroke="var(--border-default)" strokeWidth={1.2} />
              <text
                x={xs[idx]}
                y={192}
                textAnchor="middle"
                fontSize="11"
                fontFamily="var(--font-mono)"
                fill="var(--fg-secondary)"
              >
                {lbl}
              </text>
            </g>
          ))}
          {series.map((s, idx) => {
            const col = palette[idx % palette.length]
            const active = focusIdx === null || focusIdx === idx
            const bold = focusIdx === idx || (focusIdx === null && Boolean(s.highlight))
            const ly = labelY.get(idx) ?? yOf(s.values[2])
            return (
              <g
                key={`${s.name}-${idx}`}
                opacity={active ? 1 : 0.25}
                style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }}
                onClick={() => setFocusIdx(focusIdx === idx ? null : idx)}
              >
                <polyline
                  fill="none"
                  stroke={col}
                  strokeWidth={bold ? 2.4 : 1.5}
                  strokeDasharray={bold ? undefined : '3 3'}
                  points={s.values.map((v, i) => `${xs[i]},${yOf(v)}`).join(' ')}
                />
                {s.values.map((v, i) => (
                  <g key={i}>
                    <circle cx={xs[i]} cy={yOf(v)} r={bold ? 4.2 : 3.2} fill={col} />
                    {(bold || focusIdx === idx) && (
                      <text
                        x={xs[i]}
                        y={yOf(v) + (idx % 2 === 0 ? -9 : 15)}
                        textAnchor="middle"
                        fontSize="10.5"
                        fontFamily="var(--font-mono)"
                        fontWeight={600}
                        fill={col}
                      >
                        {v}
                      </text>
                    )}
                  </g>
                ))}
                <text
                  x={xs[2] + 12}
                  y={ly + 4}
                  fontSize="11.5"
                  fontWeight={bold ? 600 : 400}
                  fill={col}
                >
                  {s.name.length > 19 ? `${s.name.slice(0, 18)}…` : s.name}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      <div className="xw-pill-row">
        {series.map((s, idx) => {
          const drop = (s.values[2] - s.values[0]).toFixed(1)
          return (
            <button
              key={`${s.name}-chip`}
              type="button"
              className={`xw-pill-btn${focusIdx === idx ? ' active' : ''}`}
              onClick={() => setFocusIdx(focusIdx === idx ? null : idx)}
            >
              {s.name} ({Number(drop) >= 0 ? `+${drop}` : drop})
            </button>
          )
        })}
      </div>

      {data.source_label && <div className="xw-action-foot"><span>来源：{data.source_label}</span></div>}
    </section>
  )
}

/* ============================================================================
 * 4. 消融实验开关台（AblationLabWidget — Hairline Ledger）
 * ========================================================================== */
export function AblationLabWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: AblationLabPayload } & JumpHelperProps) {
  const [selectedId, setSelectedId] = useState(data.variants[0]?.id ?? '')
  const cur = data.variants.find((v) => v.id === selectedId) ?? data.variants[0]

  if (!cur) {
    return <div className="xw-empty-card">暂未从论文中解析出多变体消融实验表。</div>
  }

  return (
    <section className="xw-widget" data-testid="widget-ablation-lab">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot" />
          ABLATION LOOKUP
        </span>
        <JumpAnchorButton
          blockId={cur.anchor_block_id || data.anchor_block_id}
          label="查看原表"
          origin="消融实验台"
          blocksById={blocksById}
          onJumpToBlock={onJumpToBlock}
        />
      </div>

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{data.headline}</h3>
        {data.beginner_tip && <p className="xw-editorial-sub">{data.beginner_tip}</p>}
      </div>

      <div className="xw-kpi-strip">
        {cur.metrics.map((m, idx) => (
          <div key={`${m.label}-${idx}`} className="xw-kpi-box">
            <span className="xw-metric-k">{m.label}</span>
            <span className={`xw-metric-v${idx === cur.metrics.length - 1 ? ' accent' : ''}`}>{m.value}</span>
          </div>
        ))}
      </div>

      <div className="xw-note-line">
        <div className="xw-note-head">
          <strong className="xw-note-title">{cur.name}</strong>
          {cur.group && <span className="xw-mono-meta">{cur.group}</span>}
        </div>
        <p className="xw-note-body">{cur.summary}</p>
      </div>

      <div className="xw-ledger-list">
        {data.variants.map((v) => {
          const isOn = v.id === cur.id
          return (
            <button
              key={v.id}
              type="button"
              className={`xw-ledger-row${isOn ? ' active' : ''}`}
              onClick={() => setSelectedId(v.id)}
            >
              <span className="xw-ledger-left">
                <i className={`xw-status-dot${isOn ? ' active' : ''}`} />
                <span className="xw-ledger-name">{v.name}</span>
              </span>
              <span className="xw-mono-meta">
                {v.metrics.map((m) => `${m.label} ${m.value}`).join(' · ')}
              </span>
            </button>
          )
        })}
      </div>

      {data.source_label && <div className="xw-action-foot"><span>来源：{data.source_label}</span></div>}
    </section>
  )
}

/* ============================================================================
 * 5. 局限与失败解剖板（FailureAnatomyWidget）
 * ========================================================================== */
export function FailureAnatomyWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: FailureAnatomyPayload } & JumpHelperProps) {
  return (
    <section className="xw-widget" data-testid="widget-failure-anatomy">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot signal" />
          FAILURE &amp; LIMITATIONS
        </span>
      </div>

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{data.headline}</h3>
        {data.beginner_tip && <p className="xw-editorial-sub">{data.beginner_tip}</p>}
      </div>

      <div className="xw-failure-list">
        {data.items.map((it, idx) => {
          const high = it.severity >= 75
          return (
            <article key={idx} className="xw-failure-item">
              <div className="xw-failure-top">
                <strong className="xw-failure-title">
                  <i className={`xw-status-dot${high ? ' signal' : ' active'}`} />
                  {it.title}
                </strong>
                <span className={`xw-mono-tag${high ? ' signal' : ''}`}>{it.badge}</span>
              </div>
              <div className="xw-bar-track">
                <div
                  className={`xw-bar-fill${high ? ' high' : ''}`}
                  style={{ width: `${Math.min(100, Math.max(18, it.severity))}%` }}
                />
              </div>
              <p className="xw-note-body">{it.plain}</p>
              {it.advice && (
                <div className="xw-failure-advice">
                  <span>建议 · </span>
                  {it.advice}
                </div>
              )}
              <div style={{ marginTop: 6 }}>
                <JumpAnchorButton
                  blockId={it.anchor_block_id}
                  label="核对原文"
                  origin={`局限解剖 · ${it.title}`}
                  blocksById={blocksById}
                  onJumpToBlock={onJumpToBlock}
                />
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}

/* ============================================================================
 * 6. 语料与临床可信度体检（ClinicalCohortWidget）
 * ========================================================================== */
export function ClinicalCohortWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: ClinicalCohortPayload } & JumpHelperProps) {
  return (
    <section className="xw-widget" data-testid="widget-clinical-cohort">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot" />
          COHORT &amp; CLINICAL AUDIT
        </span>
      </div>

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{data.headline}</h3>
        {data.beginner_tip && <p className="xw-editorial-sub">{data.beginner_tip}</p>}
      </div>

      <div className="xw-sub-block">
        <div className="xw-sub-label">样本规模与核心流程</div>
        <div className="xw-ledger-list">
          {data.funnel_steps.map((st, idx) => (
            <div key={idx} className="xw-funnel-row">
              <div className="xw-funnel-main">
                <span className="xw-mono-idx">0{idx + 1}</span>
                <div>
                  <div className="xw-funnel-title">
                    <strong>{st.stage}</strong>
                    {st.badge && <span className="xw-mono-meta">{st.badge}</span>}
                  </div>
                  <div className="xw-funnel-detail">{st.detail}</div>
                </div>
              </div>
              <JumpAnchorButton
                blockId={st.anchor_block_id}
                label="原表"
                origin={`语料统计 · ${st.stage}`}
                blocksById={blocksById}
                onJumpToBlock={onJumpToBlock}
              />
            </div>
          ))}
        </div>
      </div>

      <hr className="xw-hairline" />

      <div className="xw-sub-block">
        <div className="xw-sub-label">可信度与落地检查</div>
        <div className="xw-check-grid">
          {data.readiness_checks.map((ch, idx) => (
            <div key={idx} className="xw-check-cell">
              <span className="xw-check-label">{ch.label}</span>
              <span className={`xw-check-val ${ch.status === 'ok' ? 'ok' : 'warn'}`}>
                <i className={`xw-status-dot ${ch.status === 'ok' ? 'active' : 'signal'}`} />
                {ch.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

/* ============================================================================
 * 7. 方法脉络与辩证板（TaxonomyDebateWidget）
 * ========================================================================== */
export function TaxonomyDebateWidget({
  data,
  blocksById,
  onJumpToBlock,
}: { data: TaxonomyDebatePayload } & JumpHelperProps) {
  const [activeBranchId, setActiveBranchId] = useState(data.branches[0]?.id ?? '')
  const cur = data.branches.find((b) => b.id === activeBranchId) ?? data.branches[0]

  return (
    <section className="xw-widget" data-testid="widget-taxonomy-debate">
      <div className="xw-kicker-row">
        <span className="xw-kicker">
          <i className="xw-kicker-dot" />
          TAXONOMY &amp; DIALECTICS
        </span>
      </div>

      <div className="xw-editorial-head">
        <h3 className="xw-editorial-lead">{data.headline}</h3>
        {data.beginner_tip && <p className="xw-editorial-sub">{data.beginner_tip}</p>}
      </div>

      {data.branches.length > 0 && (
        <div className="xw-ledger-list">
          {data.branches.map((br, idx) => (
            <button
              key={br.id}
              type="button"
              className={`xw-ledger-row${br.id === cur?.id ? ' active' : ''}`}
              onClick={() => setActiveBranchId(br.id)}
            >
              <span className="xw-ledger-left">
                <span className="xw-mono-idx">0{idx + 1}</span>
                <span>
                  <strong className="xw-ledger-name">{br.title}</strong>
                  {br.summary && <div className="xw-funnel-detail">{br.summary}</div>}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="xw-dialectic-grid">
        <div className="xw-note-line">
          <div className="xw-note-title">作者核心主张</div>
          <p className="xw-note-body">{data.author_claim}</p>
        </div>
        <div className="xw-note-line signal">
          <div className="xw-note-title">审稿人追问与边界</div>
          <p className="xw-note-body">{data.counter_boundary}</p>
        </div>
      </div>

      {cur?.anchor_block_id && (
        <div className="xw-action-foot">
          <span>当前分支：{cur.title}</span>
          <JumpAnchorButton
            blockId={cur.anchor_block_id}
            label="定位原文"
            origin={`脉络分支 · ${cur.title}`}
            blocksById={blocksById}
            onJumpToBlock={onJumpToBlock}
          />
        </div>
      )}
    </section>
  )
}
