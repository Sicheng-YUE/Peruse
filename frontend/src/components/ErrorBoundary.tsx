import { Component, type ErrorInfo, type ReactNode } from 'react'
import { ErrorNotice } from './ErrorNotice'
import { Icon } from './Icon'

/**
 * 最后一道防线（复核必须改 7）：渲染期异常不再整页白屏，而是显示可读的错误与“重新加载 / 返回论文库”。
 * 正常路径上的数据已在 API 客户端按契约校验，这里只兜住漏网的情况。resetKey 变化（切换页面）时复位。
 */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null; key?: string }> {
  state: { error: Error | null; key?: string } = { error: null, key: this.props.resetKey }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  static getDerivedStateFromProps(props: { resetKey?: string }, state: { error: Error | null; key?: string }) {
    if (props.resetKey !== state.key) return { error: null, key: props.resetKey }
    return null
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[Peruse] 界面渲染出错：', error, info.componentStack)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <main className="mx-auto w-full max-w-[720px] p-pad" data-testid="render-error">
        <ErrorNotice
          error={{ code: 'INTERNAL_ERROR', message: `界面渲染出错：${error.message || '未知错误'}`, retryable: true }}
          actions={
            <>
              <button type="button" className="xw-btn" onClick={() => window.location.reload()}>
                <Icon name="retry" size={16} /> 重新加载
              </button>
              <a href="#/" className="xw-btn no-underline">
                返回论文库
              </a>
            </>
          }
        />
      </main>
    )
  }
}
