import { useLayoutEffect, useRef, useState } from 'react'
import type { AskAction, AskSelection } from '../qa/types'
import { computeFloatingToolbarPosition, type FloatingSelectionAnchor } from './textSelection'

export interface SelectionToolbarV2Props {
  selection: {
    payload: AskSelection
    anchor: FloatingSelectionAnchor
    key: string
    /** 选区跨越超过 8 个段落：只取前 8 个，回答可能没有出处芯片 */
    overflow?: boolean
  }
  hasActiveProfile: boolean
  /** 无可用画像时的提示（默认「未设置研究画像…」；空画像传入专门文案） */
  noProfileMessage?: string
  modelConfigured: boolean
  onAction: (action: AskAction, payload: AskSelection) => void
  onGuideToSettings?: () => void
  /** 容器内绝对定位时传入（用于 PdfViewer）；默认视口 fixed 定位 */
  positionMode?: 'fixed' | 'absolute'
  absoluteTop?: number
}

/**
 * v0.2 M7 划词浮条（规格 §3.3 & §4.3）：
 * - 四个动作：解释 / 翻译 / 追问 / 结合我的方向
 * - 无画像时「结合我的方向」置灰并提示
 * - 模型未配置时浮条仍显示，点击任一动作引导到设置
 * - 优先位于选区上方，空间不足时自动翻转到选区下方
 */
export function SelectionToolbarV2({
  selection,
  hasActiveProfile,
  noProfileMessage,
  modelConfigured,
  onAction,
  onGuideToSettings,
  positionMode = 'fixed',
  absoluteTop,
}: SelectionToolbarV2Props) {
  const barRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 320, height: 42 })

  useLayoutEffect(() => {
    const el = barRef.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      const w = r.width || el.offsetWidth || 320
      const h = r.height || el.offsetHeight || 42
      setSize((prev) =>
        Math.abs(prev.width - w) > 0.5 || Math.abs(prev.height - h) > 0.5 ? { width: w, height: h } : prev,
      )
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [selection.key])

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900
  const pos = computeFloatingToolbarPosition(selection.anchor, size.width, size.height, vw, vh)

  const handleClick = (action: AskAction) => {
    if (!modelConfigured) {
      onGuideToSettings?.()
      return
    }
    onAction(action, selection.payload)
  }

  const style: React.CSSProperties =
    positionMode === 'absolute'
      ? {
          position: 'absolute',
          top: absoluteTop ?? 8,
          left: '50%',
          transform: 'translateX(-50%)',
        }
      : {
          position: 'fixed',
          top: pos.top,
          left: pos.left,
        }

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label="划词操作浮条"
      data-testid="selection-toolbar-v2"
      data-placement={positionMode === 'fixed' ? pos.placement : undefined}
      className="selection-toolbar"
      style={style}
      onMouseDown={(e) => {
        // 避免点击浮条按钮时在 click 前清掉选区；不影响文本层自身的选中与复制
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <div className="selection-toolbar-row">
        <button
          type="button"
          className="selection-action"
          data-testid="sel-v2-explain"
          onClick={() => handleClick('explain')}
        >
          解释
        </button>
        <button
          type="button"
          className="selection-action"
          data-testid="sel-v2-translate"
          onClick={() => handleClick('translate')}
        >
          翻译
        </button>
        <button
          type="button"
          className="selection-action"
          data-testid="sel-v2-followup"
          onClick={() => handleClick('followup')}
        >
          追问
        </button>
        <button
          type="button"
          className="selection-action persona-action"
          data-testid="sel-v2-my-direction"
          disabled={!hasActiveProfile}
          aria-disabled={!hasActiveProfile}
          title={hasActiveProfile ? '结合当前研究画像分析选段' : (noProfileMessage ?? '无研究画像：请先在研究画像页设置当前画像')}
          onClick={() => handleClick('my_direction')}
        >
          结合我的方向
        </button>
      </div>
      {!hasActiveProfile && (
        <div className="selection-toolbar-hint" data-testid="sel-v2-no-profile-hint">
          {noProfileMessage ?? '未设置研究画像，「结合我的方向」暂不可用'}
        </div>
      )}
      {selection.overflow && (
        <div className="selection-toolbar-hint" role="note" data-testid="sel-v2-overflow-hint">
          选区跨越超过 8 个段落，只取前 8 个；回答可能没有出处，建议缩小选区
        </div>
      )}
      {!modelConfigured && (
        <div className="selection-toolbar-hint" data-testid="sel-v2-unconfigured-hint">
          尚未配置模型，点击任一动作前往设置
        </div>
      )}
    </div>
  )
}
