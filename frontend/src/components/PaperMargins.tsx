import { useEffect, useState, type MouseEvent } from 'react'
import { useTheme } from '../theme/context'

/**
 * 宣纸纤维微噪点纹理覆盖层（极轻内联 SVG，pointer-events: none，昼夜自适应）
 */
export function PaperTextureOverlay() {
  return <div className="xw-paper-grain" aria-hidden="true" />
}

/**
 * 书架首页空白侧边雅致装饰（宽屏 >= 1340px 浮现）：
 * - 左侧：古典竖排藏书线与朱砂小印（点击可重温开屏）
 * - 右侧：藏书札记（馆藏计数、当前松烟昼夜氛围、经典治学短笺）
 */
export function ShelfMarginalia({
  paperCount,
  readyCount,
  onReplaySplash,
}: {
  paperCount: number
  readyCount: number
  onReplaySplash?: () => void
}) {
  const { mode, toggleMode } = useTheme()
  const [stamped, setStamped] = useState(false)

  const handleSealClick = () => {
    setStamped(true)
    window.setTimeout(() => setStamped(false), 380)
    onReplaySplash?.()
  }

  const handleToggle = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    toggleMode({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })
  }

  return (
    <>
      <aside className="xw-margin-rail xw-margin-left" aria-hidden="true">
        <div className="xw-margin-line" />
        <div className="xw-margin-vertical">EX LIBRIS · Peruse 藏书阁</div>
        <button
          type="button"
          className={`xw-margin-seal${stamped ? ' is-stamped' : ''}`}
          onClick={handleSealClick}
          tabIndex={-1}
          title="重温书卷启封动画"
        >
          循
        </button>
        <div className="xw-margin-line short" />
      </aside>

      <aside className="xw-margin-rail xw-margin-right" aria-label="藏书札记">
        <div className="xw-almanac-card">
          <div className="xw-kicker">
            <i className="xw-kicker-dot" />
            <span>藏书札记</span>
          </div>
          <div className="xw-almanac-stats">
            <div>
              <span className="xw-almanac-num">{String(paperCount).padStart(2, '0')}</span>
              <span className="xw-almanac-lbl">已入藏</span>
            </div>
            <div>
              <span className="xw-almanac-num">{String(readyCount).padStart(2, '0')}</span>
              <span className="xw-almanac-lbl">已精编</span>
            </div>
          </div>
          <hr className="xw-hairline" />
          <p className="xw-almanac-quote">
            「好读书，不求甚解；每有会意，便欣然忘食。」
          </p>
          <button type="button" className="xw-almanac-mode" onClick={handleToggle}>
            <i className="xw-status-dot active" />
            <span>{mode === 'dark' ? '寒山墨玉 · 夜间' : '宣纸松烟 · 昼间'}</span>
          </button>
        </div>
      </aside>
    </>
  )
}

/**
 * 全景页空白侧边「墨水阅读进度尺 + 书签导航」（宽屏 >= 1320px 浮现）：
 * - 顶部 2px 墨绿进度丝线
 * - 左侧：实时生长的墨水刻度尺（0% → 100%）
 * - 右侧：精致书签索引，点击丝滑滚至对应版块
 */
export function PanoramaMarginalia({
  pageCount,
  hasAdaptive,
}: {
  pageCount?: number | null
  hasAdaptive: boolean
}) {
  const [progress, setProgress] = useState(0)
  const [activeKey, setActiveKey] = useState('tldr')

  useEffect(() => {
    const update = () => {
      const el = document.querySelector('.main-area') as HTMLElement | null
      const scrollTop = el ? el.scrollTop : window.scrollY
      const scrollHeight = el ? el.scrollHeight - el.clientHeight : document.documentElement.scrollHeight - window.innerHeight
      const pct = scrollHeight > 10 ? Math.max(0, Math.min(100, (scrollTop / scrollHeight) * 100)) : 0
      setProgress(Math.round(pct))

      const anchors: Array<[string, string]> = [
        ['tldr', '[data-testid="panorama-tldr"]'],
        ['adaptive', '[data-testid="panorama-adaptive-card"]'],
        ['heat', '.section-heat-card, [data-testid="section-heat-bar"]'],
        ['figure', '.figure-hero-card, [data-testid="figure-hero"]'],
        ['blueprint', '[data-testid="blueprint-flow"]'],
        ['claims', '[data-testid="claim-evidence-list"]'],
      ]
      let current = 'tldr'
      for (const [key, sel] of anchors) {
        const node = document.querySelector(sel)
        if (!node) continue
        const rect = node.getBoundingClientRect()
        if (rect.top <= 240) current = key
      }
      setActiveKey(current)
    }

    const scroller = document.querySelector('.main-area')
    scroller?.addEventListener('scroll', update, { passive: true })
    window.addEventListener('scroll', update, { passive: true })
    update()
    return () => {
      scroller?.removeEventListener('scroll', update)
      window.removeEventListener('scroll', update)
    }
  }, [])

  const scrollToTestId = (sel: string) => {
    const node = document.querySelector(sel)
    node?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const bookmarks = [
    { key: 'tldr', label: '一句话主旨', sel: '[data-testid="panorama-tldr"]' },
    ...(hasAdaptive ? [{ key: 'adaptive', label: 'AI 定制工作台', sel: '[data-testid="panorama-adaptive-card"]' }] : []),
    { key: 'heat', label: '章节阅读路线', sel: '.section-heat-card, [data-testid="section-heat-bar"]' },
    { key: 'figure', label: '核心原图', sel: '.figure-hero-card, [data-testid="figure-hero"]' },
    { key: 'blueprint', label: '研究脉络', sel: '[data-testid="blueprint-flow"]' },
    { key: 'claims', label: '结论与实验', sel: '[data-testid="claim-evidence-list"]' },
  ]

  return (
    <>
      <div className="xw-top-ink-progress" aria-hidden="true">
        <div className="xw-top-ink-progress-fill" style={{ width: `${progress}%` }} />
      </div>

      <aside className="xw-margin-rail xw-margin-left" aria-hidden="true">
        <div className="xw-ink-ruler">
          <div className="xw-ink-ruler-track">
            <div className="xw-ink-ruler-fill" style={{ height: `${Math.max(8, progress)}%` }} />
          </div>
          <span className="xw-mono-meta">{String(progress).padStart(2, '0')}%</span>
        </div>
        <div className="xw-margin-vertical">
          PANORAMA · 全景卷{pageCount ? ` · ${pageCount}P` : ''}
        </div>
      </aside>

      <aside className="xw-margin-rail xw-margin-right" aria-label="全景页书签">
        <nav className="xw-ribbon-nav">
          <div className="xw-kicker" style={{ marginBottom: 6 }}>
            <i className="xw-kicker-dot" />
            <span>卷内书签</span>
          </div>
          {bookmarks.map((bm, idx) => (
            <button
              key={bm.key}
              type="button"
              className={`xw-ribbon-item${activeKey === bm.key ? ' active' : ''}`}
              onClick={() => scrollToTestId(bm.sel)}
            >
              <span className="xw-mono-idx">0{idx + 1}</span>
              <span>{bm.label}</span>
            </button>
          ))}
        </nav>
      </aside>
    </>
  )
}
