import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from './ErrorBoundary'
import { ErrorNotice } from './ErrorNotice'

function Boom(): never {
  throw new Error('坏数据')
}

describe('渲染期异常兜底（复核必须改 7）', () => {
  it('子树抛错时显示可读错误与重新加载，而不是白屏；resetKey 变化后复位', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rerender } = render(
      <ErrorBoundary resetKey="a">
        <Boom />
      </ErrorBoundary>,
    )
    expect(screen.getByTestId('render-error')).toHaveTextContent('界面渲染出错：坏数据')
    expect(screen.getByRole('button', { name: /重新加载/ })).toBeInTheDocument()
    rerender(
      <ErrorBoundary resetKey="b">
        <p>正常</p>
      </ErrorBoundary>,
    )
    spy.mockRestore()
    expect(screen.getByText('正常')).toBeInTheDocument()
  })

  it('ErrorNotice 对非字符串 message 兜底，不把对象当 React 子节点', () => {
    const bad = { code: 'X', message: { detail: 'gone' } as unknown as string, retryable: false }
    render(<ErrorNotice error={bad} />)
    expect(screen.getByRole('alert')).toHaveTextContent('（错误信息格式不正确）')
  })
})
