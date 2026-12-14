import type { ReactNode } from 'react'
import type { ApiError } from '../api/types'
import { Icon } from '../components/Icon'
import { presentProfileError, PROFILE_WARNING_CODES } from './present'

/** 与 components/ErrorNotice 同一视觉约定（状态浅底 + 1px 状态边框，标题用状态色），换成画像错误文案 */
export function ProfileNotice({ error, hint: hintOverride, actions, compact = true }: { error: ApiError; hint?: string; actions?: ReactNode; compact?: boolean }) {
  const { title, hint: defaultHint } = presentProfileError(error)
  const hint = hintOverride ?? defaultHint
  const warn = PROFILE_WARNING_CODES.has(error.code)
  const box = warn ? 'border-warning-border bg-warning-bg' : 'border-error-border bg-error-bg'
  const tone = warn ? 'text-warning' : 'text-error'
  const message = typeof error.message === 'string' ? error.message : ''
  return (
    <div
      role="alert"
      data-code={String(error.code)}
      data-tone={warn ? 'warning' : 'error'}
      className={`flex gap-3 border text-fg ${box} ${compact ? 'rounded-ctl p-3' : 'rounded-panel p-pad'}`}
    >
      <Icon name="alert" size={18} className={`mt-0.5 shrink-0 ${tone}`} />
      <div className="flex min-w-0 flex-col gap-1">
        <p className={`font-semibold ${tone}`}>{title}</p>
        {message && <p className="text-fg">{message}</p>}
        {hint && <p className="xw-meta text-fg">{hint}</p>}
        {actions && <div className="mt-2 flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  )
}
