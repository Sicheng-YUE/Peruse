import { useLayoutEffect, useRef, useState, type Ref } from 'react'
import type { AskAction, AskSelection } from '../qa/types'
import { computeToolbarTop, type ActiveSelection } from './selection'

/**
 * 划词浮条：在 pdfjs 文本层选中文字后出现。
 * 四个动作：中文解释 / Explain in EN / 结合我的方向（有当前研究画像时可点，无画像时置灰并引导去画像页） / 追问。
 * 按浮条实测高度上下翻转并钳位在容器内，避免遮住选区或越出视口。
 */
export function SelectionToolbar({
  selection,
  onAction,
  hasActiveProfile = false,
  ref,
}: {
  selection: ActiveSelection
  onAction: (action: AskAction, payload: AskSelection) => void
  hasActiveProfile?: boolean
  ref?: Ref<HTMLDivElement>
}) {
  const localRef = useRef<HTMLDivElement>(null)
  const [measuredHeight, setMeasuredHeight] = useState(0)

  const setRefs = (el: HTMLDivElement | null) => {
    localRef.current = el
    if (typeof ref === 'function') ref(el)
    else if (ref) ref.current = el
  }

  useLayoutEffect(() => {
    const el = localRef.current
    if (!el) return
    const measure = () => {
      const h = el.getBoundingClientRect().height || el.offsetHeight
      setMeasuredHeight((prev) => (Math.abs(prev - h) > 0.5 ? h : prev))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [selection.key])

  const top = computeToolbarTop(selection.anchor, measuredHeight)

  return (
    <div
      ref={setRefs}
      role="toolbar"
      aria-label="划词操作"
      data-testid="selection-toolbar"
      className="xw-selection-toolbar"
      style={{ top }}
      onMouseDown={(e) => {
        // 避免点击浮条按钮时在 click 前清掉选区；不影响文本层自身的选中与复制
        e.preventDefault()
      }}
    >
      <div className="xw-selection-actions">
        <button
          type="button"
          className="xw-btn"
          data-testid="sel-action-explain-zh"
          onClick={() => onAction('explain_zh', selection.payload)}
        >
          中文解释
        </button>
        <button
          type="button"
          className="xw-btn"
          data-testid="sel-action-explain-en"
          onClick={() => onAction('explain_en', selection.payload)}
        >
          Explain in EN
        </button>
        <button
          type="button"
          className="xw-btn"
          data-testid="sel-action-my-direction"
          disabled={!hasActiveProfile}
          aria-disabled={!hasActiveProfile}
          title={hasActiveProfile ? undefined : "请先建立当前研究画像"}
          onClick={() => onAction('my_direction', selection.payload)}
        >
          结合我的方向
        </button>
        <button
          type="button"
          className="xw-btn xw-btn-primary"
          data-testid="sel-action-followup"
          onClick={() => onAction('followup', selection.payload)}
        >
          追问
        </button>
      </div>
      {!hasActiveProfile && <p className="xw-selection-hint" data-testid="relate-profile-hint">
        「结合我的方向」需要研究画像，<a href="#/profile">去我的研究画像</a>
      </p>}
    </div>
  )
}
