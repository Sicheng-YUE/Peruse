import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useFocusTrap } from '../lib/focus'
import {
  clearPerfSamples,
  getPerfSamples,
  PERF_LABELS,
  PERF_TARGETS,
  perfP95,
  recentPerfSamples,
  subscribePerf,
  type PerfName,
} from '../lib/perf'
import { Icon } from './Icon'

const NAMES = Object.keys(PERF_LABELS) as PerfName[]

function fmt(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`
}

/**
 * 性能面板（仅开发构建，⌘K → 「性能面板」）：最近 20 次打点与各指标 p95，对照规格 §6.1 的目标。
 * 只显示数值与标签，不含论文标题或正文。
 */
export function PerfPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const all = useSyncExternalStore(subscribePerf, getPerfSamples, getPerfSamples)
  const panelRef = useRef<HTMLDivElement>(null)
  useFocusTrap(panelRef, open)

  useEffect(() => {
    if (!open) return
    const prev = document.activeElement as HTMLElement | null
    panelRef.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      prev?.focus?.()
    }
  }, [open, onClose])

  if (!open) return null
  const recent = recentPerfSamples(20)

  return (
    <div
      className="cmd-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label="性能面板" tabIndex={-1} className="cmd-panel perf-panel">
        <div className="perf-head">
          <h2>性能面板（开发构建）</h2>
          <div className="perf-head-actions">
            <button type="button" className="btn-ghost" onClick={clearPerfSamples}>
              清空
            </button>
            <button type="button" className="icon-btn icon-btn-square" onClick={onClose} aria-label="关闭性能面板">
              <Icon name="close" size={16} />
            </button>
          </div>
        </div>
        <p className="setting-desc perf-note">
          最近 20 次打点（<code>xw:*</code>）。p95 取自本次会话最多 200 个样本，冷与缓存命中分开统计，目标取自规格 §6.1。
        </p>
        <table className="perf-table" aria-label="各指标 p95">
          <thead>
            <tr>
              <th scope="col">指标</th>
              <th scope="col">冷热</th>
              <th scope="col">次数</th>
              <th scope="col">p95</th>
              <th scope="col">目标</th>
            </tr>
          </thead>
          <tbody>
            {NAMES.flatMap((n) =>
              (['warm', 'cold'] as const).map((c) => {
                const target = PERF_TARGETS[n][c]
                const rows = all.filter((x) => x.name === n && x.cache === c)
                if (target === null && rows.length === 0) return null
                const p95 = perfP95(n, all, c)
                const over = p95 !== null && target !== null && p95 > target
                return (
                  <tr key={`${n}-${c}`} data-over={over ? 'true' : undefined}>
                    <th scope="row">{PERF_LABELS[n]}</th>
                    <td>{c === 'warm' ? '缓存命中' : '冷'}</td>
                    <td>{rows.length}</td>
                    <td>{p95 === null ? '—' : fmt(p95)}</td>
                    <td>{target === null ? '—' : `≤ ${fmt(target)}`}</td>
                  </tr>
                )
              }),
            )}
            {all.some((x) => x.cache === null) && (
              <tr>
                <th scope="row">未分类</th>
                <td>—</td>
                <td>{all.filter((x) => x.cache === null).length}</td>
                <td>—</td>
                <td>—</td>
              </tr>
            )}
          </tbody>
        </table>
        <ol className="perf-list" aria-label="最近 20 次打点">
          {recent.length === 0 && <li className="perf-empty">还没有打点：打开论文、切换视图或点一个出处芯片试试。</li>}
          {recent.map((s) => (
            <li key={s.seq} className="perf-row">
              <span className="perf-name">{PERF_LABELS[s.name]}</span>
              <span className="perf-ms">{fmt(s.ms)}</span>
              <span className="perf-detail">{s.cache === 'warm' ? '缓存命中' : s.cache === 'cold' ? '冷' : ''}</span>
              <span className="perf-detail">
                {s.detail
                  ? Object.entries(s.detail)
                      .map(([k, v]) => `${k}=${String(v)}`)
                      .join(' · ')
                  : ''}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  )
}
