import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

export interface JumpBackToastProps {
  label: string | null
  onJumpBack: () => void
  onDismiss: () => void
}

/**
 * 出处跳转后的「回到刚才」轻浮条（规格 §3.3 / §4.2）：
 * - 8 秒自动收起，回调存入 ref 避免父组件重渲染重置计时
 * - 悬停或获得焦点时暂停计时
 * - 支持 `[` 快捷键立即返回
 */
export function JumpBackToast({ label, onJumpBack, onDismiss }: JumpBackToastProps) {
  const [paused, setPaused] = useState(false)
  const onJumpBackRef = useRef(onJumpBack)
  const onDismissRef = useRef(onDismiss)

  useEffect(() => {
    onJumpBackRef.current = onJumpBack
    onDismissRef.current = onDismiss
  })

  useEffect(() => {
    if (!label || paused) return
    const timer = window.setTimeout(() => onDismissRef.current(), 8000)
    return () => window.clearTimeout(timer)
  }, [label, paused])

  useEffect(() => {
    if (!label) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '[' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault()
        onJumpBackRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [label])

  if (!label) return null

  return (
    <div
      className="jump-back-toast"
      role="status"
      data-testid="jump-back-toast"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaused(false)
      }}
    >
      <span>已跳转 · 原位置：{label}</span>
      <button type="button" className="btn-primary" style={{ padding: '5px 12px' }} onClick={() => onJumpBackRef.current()}>
        <Icon name="back" size={14} />
        回到刚才
      </button>
    </div>
  )
}
