import { SOURCE_LABEL } from './labels'
import type { ProfileSource } from './types'

/** 来源芯片：手写用强调色文字，外部来源用次级文字；只用现有 Token */
export function SourceChip({ source, hidden = false }: { source: ProfileSource; hidden?: boolean }) {
  const tone = source === 'manual' ? 'text-accent' : 'text-fg-muted'
  return (
    <span
      className={`xw-meta inline-flex shrink-0 items-center rounded-ctl border border-line px-1.5 leading-[20px] ${tone} ${hidden ? 'line-through' : ''}`}
      data-source={source}
      title={`来源：${SOURCE_LABEL[source]}`}
    >
      {SOURCE_LABEL[source]}
    </span>
  )
}
