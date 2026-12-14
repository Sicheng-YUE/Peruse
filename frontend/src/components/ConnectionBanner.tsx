import { useSyncExternalStore } from 'react'
import { getConnectionState, subscribeConnection } from '../lib/connectivity'
import { Icon } from './Icon'

/**
 * 与本机服务断开时的顶部提示（规格 §6.2）。不属于顶栏的 5 个元素，单独一条固定在页面最上方；
 * 已加载的原文、原图继续可读，恢复后自动消失。
 */
export function ConnectionBanner() {
  const state = useSyncExternalStore(subscribeConnection, getConnectionState, () => 'online' as const)
  if (state === 'online') return null
  return (
    <div className="connection-banner" role="status" aria-live="polite" data-testid="connection-banner">
      <Icon name="alert" size={16} />
      <span>与本机服务断开，正在重连</span>
      <span className="connection-banner-sub">已加载的原文与原图仍可阅读</span>
    </div>
  )
}
