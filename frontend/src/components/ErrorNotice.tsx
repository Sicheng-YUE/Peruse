import type { ReactNode } from 'react'
import { presentError } from '../api/errors'
import type { ApiError } from '../api/types'
import { Icon } from './Icon'
import { toneForError, type NoticeTone } from './noticeTone'

const TONE_CLASS: Record<NoticeTone, { box: string; title: string }> = {
  error: { box: 'border-error-border bg-error-bg', title: 'text-error' },
  warning: { box: 'border-warning-border bg-warning-bg', title: 'text-warning' },
}

/**
 * 状态提示条（视觉补缺文档「组件使用约定」1）：
 * 背景用状态浅底、四周 1px 状态边框，标题与图标用状态色，说明正文用主文字色。
 */
export function ErrorNotice({
  error,
  actions,
  compact = false,
  tone,
}: {
  error: ApiError
  actions?: ReactNode
  compact?: boolean
  tone?: NoticeTone
}) {
  const { title, hint } = presentError(error)
  const t = tone ?? toneForError(error)
  // 兜底：错误对象若来自未校验的来源，非字符串字段不直接进 JSX（对象作 React 子节点会白屏）
  const message = typeof error.message === 'string' ? error.message : error.message == null ? '' : '（错误信息格式不正确）'
  const cls = TONE_CLASS[t]
  return (
    <div
      role="alert"
      data-code={String(error.code)}
      data-tone={t}
      className={`flex gap-3 border text-fg ${cls.box} ${compact ? 'rounded-ctl p-3' : 'rounded-panel p-pad'}`}
    >
      <Icon name="alert" size={18} className={`mt-0.5 shrink-0 ${cls.title}`} />
      <div className="flex min-w-0 flex-col gap-1">
        <p className={`font-semibold ${cls.title}`}>{title}</p>
        {message && <p className="text-fg">{message}</p>}
        {hint && <p className="xw-meta text-fg">{hint}</p>}
        {actions && <div className="mt-2 flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  )
}
