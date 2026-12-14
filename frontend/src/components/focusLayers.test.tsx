import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { useRef } from 'react'
import { useFocusTrap } from '../lib/focus'

// 复核必须改 8

function Drawer({ name, open }: { name: string; open: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, open)
  if (!open) return null
  return (
    <div ref={ref} role="dialog" aria-label={name}>
      <button type="button">{name} 1</button>
      <button type="button">{name} 2</button>
    </div>
  )
}

describe('两个抽屉同时打开：只有最上层约束焦点', () => {
  it('Tab / Shift+Tab 在后打开的抽屉内循环，不会卡住', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <>
        <Drawer name="目录" open />
        <Drawer name="设置" open={false} />
      </>,
    )
    rerender(
      <>
        <Drawer name="目录" open />
        <Drawer name="设置" open />
      </>,
    )
    screen.getByRole('button', { name: '设置 1' }).focus()
    const seen: string[] = []
    for (let i = 0; i < 4; i++) {
      await user.tab()
      seen.push(document.activeElement?.textContent ?? '')
    }
    expect(seen).toEqual(['设置 2', '设置 1', '设置 2', '设置 1'])
    await user.tab({ shift: true })
    expect(document.activeElement?.textContent).toBe('设置 2')
    // 关掉上层后，下层恢复约束
    rerender(
      <>
        <Drawer name="目录" open />
        <Drawer name="设置" open={false} />
      </>,
    )
    screen.getByRole('button', { name: '目录 2' }).focus()
    await user.tab()
    expect(document.activeElement?.textContent).toBe('目录 1')
  })
})
