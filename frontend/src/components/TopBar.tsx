import type { MouseEvent } from 'react'
import { useTheme } from '../theme/context'
import { Icon } from './Icon'

export interface TopBarProps {
  mode: 'bookshelf' | 'paper' | 'profile'
  paperTitle?: string
  paperFullTitle?: string
  paperView?: 'panorama' | 'read'
  onBack?: () => void
  onChangePaperView?: (view: 'panorama' | 'read') => void
  onAddPaper?: () => void
  onOpenCommand?: () => void
  onOpenSettings: () => void
  onReplaySplash?: () => void
}

/**
 * 顶栏（纸墨学刊 × 寒山墨玉）：
 * 昼夜切换按钮传入点击中心坐标，触发径向水墨扩散昼夜过渡动画。
 */
export function TopBar({
  mode,
  paperTitle,
  paperFullTitle,
  paperView = 'panorama',
  onBack,
  onChangePaperView,
  onAddPaper,
  onOpenCommand,
  onOpenSettings,
  onReplaySplash,
}: TopBarProps) {
  const { mode: resolvedTheme, toggleMode } = useTheme()

  const handleToggleTheme = (e: MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    toggleMode({
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    })
  }

  const themeBtn = (
    <button
      type="button"
      className="icon-btn icon-btn-square xw-theme-btn"
      onClick={handleToggleTheme}
      aria-label={resolvedTheme === 'dark' ? '切换到昼间宣纸模式' : '切换到夜间松墨模式'}
      title={resolvedTheme === 'dark' ? '切换到昼间宣纸模式' : '切换到夜间松墨模式'}
    >
      <span className="xw-theme-icon-spin" key={resolvedTheme}>
        <Icon name={resolvedTheme === 'dark' ? 'sun' : 'moon'} size={16} />
      </span>
    </button>
  )

  const cmdButton = onOpenCommand ? (
    <button
      type="button"
      className="icon-btn topbar-cmd-btn"
      onClick={onOpenCommand}
      aria-label="打开命令面板"
      title="快速跳转与命令 (⌘K / Ctrl+K)"
    >
      <Icon name="search" size={14} />
      <span className="topbar-cmd-kbd">⌘K</span>
    </button>
  ) : null

  if (mode === 'bookshelf') {
    return (
      <header className="topbar" data-testid="topbar-bookshelf">
        <div className="topbar-left">
          <button
            type="button"
            className="brand-mark xw-brand-trigger"
            onClick={onReplaySplash}
            title="点击重温书卷启封动画"
          >
            <span className="xw-mini-seal" aria-hidden="true">循</span>
            <span>Peruse</span>
            <span className="xw-ver-pill">2.2</span>
          </button>
        </div>
        <div className="topbar-right">
          {cmdButton}
          {onAddPaper && (
            <button type="button" className="btn-primary" onClick={onAddPaper}>
              <Icon name="plus" size={15} />
              <span>添加论文</span>
            </button>
          )}
          {themeBtn}
          <button
            type="button"
            className="icon-btn icon-btn-square"
            onClick={onOpenSettings}
            aria-label="打开设置"
            title="设置"
          >
            <Icon name="settings" size={16} />
          </button>
        </div>
      </header>
    )
  }

  if (mode === 'profile') {
    return (
      <header className="topbar" data-testid="topbar-profile">
        <div className="topbar-left">
          <button type="button" className="topbar-back" onClick={onBack}>
            <Icon name="back" size={16} />
            <span>书架</span>
          </button>
          <span className="topbar-title">研究画像</span>
        </div>
        <div className="topbar-right">
          {cmdButton}
          {themeBtn}
          <button
            type="button"
            className="icon-btn icon-btn-square"
            onClick={onOpenSettings}
            aria-label="打开设置"
            title="设置"
          >
            <Icon name="settings" size={16} />
          </button>
        </div>
      </header>
    )
  }

  return (
    <header className="topbar" data-testid="topbar-paper">
      <div className="topbar-left">
        <button type="button" className="topbar-back" onClick={onBack} aria-label="返回书架">
          <Icon name="back" size={16} />
          <span>书架</span>
        </button>
        <span className="topbar-title" title={paperFullTitle ?? paperTitle}>
          {paperTitle}
        </span>
      </div>

      <div className="topbar-right">
        <div className="segmented" role="tablist" aria-label="全景与精读切换">
          <button
            type="button"
            role="tab"
            aria-selected={paperView === 'panorama'}
            className="segmented-item"
            onClick={() => onChangePaperView?.('panorama')}
          >
            全景
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={paperView === 'read'}
            className="segmented-item"
            onClick={() => onChangePaperView?.('read')}
          >
            精读
          </button>
        </div>

        {cmdButton}
        {themeBtn}

        <button
          type="button"
          className="icon-btn icon-btn-square"
          onClick={onOpenSettings}
          aria-label="打开设置"
          title="设置"
        >
          <Icon name="settings" size={16} />
        </button>
      </div>
    </header>
  )
}
