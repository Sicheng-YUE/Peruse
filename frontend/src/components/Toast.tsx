/**
 * 轻提示容器：常驻 DOM 保证屏幕阅读器稳定播报 aria-live 更新。
 */
export function Toast({ message }: { message: string | null }) {
  return (
    <div role="status" aria-live="polite" aria-atomic="true">
      {message && <div className="toast-bar">{message}</div>}
    </div>
  )
}
