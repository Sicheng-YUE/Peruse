import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { arrowTarget } from '../lib/focus'

/** WAI-ARIA 单选组：组内只有选中项可 Tab 到达，方向键切换并选中 */
export function Segment<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
}) {
  const groupRef = useRef<HTMLDivElement>(null)
  // WAI-ARIA 单选组：组内只有选中项可 Tab 到达，方向键切换并选中
  const onKeyDown = (e: ReactKeyboardEvent, i: number) => {
    const t = arrowTarget(e.key, i, options.length, 'both')
    if (t === null) return
    e.preventDefault()
    onChange(options[t].value)
    groupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]')[t]?.focus()
  }
  return (
    <div ref={groupRef} role="radiogroup" aria-label={label} className="xw-segment">
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => onKeyDown(e, i)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}
