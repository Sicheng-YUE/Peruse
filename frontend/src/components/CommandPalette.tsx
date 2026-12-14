import { useEffect, useMemo, useRef, useState } from 'react'
import { PERF_PANEL_ENABLED } from '../lib/perf'
import { formatSectionLabel } from '../lib/sectionTree'
import type { MockDemoState, Structure } from '../api/v02Types'
import { useTheme } from '../theme/context'

export interface CommandAction {
  id: string
  label: string
  hint: string
  run: () => void
}

export interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  paperId?: string
  defaultBlockId?: string
  structure?: Structure | null
  isMockMode?: boolean
  onNavigateBookshelf: () => void
  onNavigatePanorama: (paperId: string) => void
  onNavigateDeepRead: (paperId: string, blockId?: string) => void
  onNavigateProfile: () => void
  onOpenSettings: () => void
  onOpenQaHistory?: () => void
  /** 仅开发构建传入：打开性能面板（规格 §6.1） */
  onOpenPerfPanel?: () => void
  onDemoStateChange?: (s: MockDemoState) => void
}

export function CommandPalette(props: CommandPaletteProps) {
  if (!props.open) return null
  return <CommandPaletteDialog {...props} />
}

function CommandPaletteDialog({
  onClose,
  paperId,
  defaultBlockId,
  structure,
  isMockMode = false,
  onNavigateBookshelf,
  onNavigatePanorama,
  onNavigateDeepRead,
  onNavigateProfile,
  onOpenSettings,
  onOpenQaHistory,
  onOpenPerfPanel,
  onDemoStateChange,
}: CommandPaletteProps) {
  const { mode, toggleMode } = useTheme()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const prevFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10)
    return () => {
      window.clearTimeout(timer)
      prevFocusRef.current?.focus?.()
    }
  }, [])

  const actions = useMemo<CommandAction[]>(() => {
    const list: CommandAction[] = []

    if (paperId) {
      list.push(
        {
          id: 'go-panorama',
          label: '切换到全景页（30 秒速览）',
          hint: 'G P',
          run: () => onNavigatePanorama(paperId),
        },
        {
          id: 'go-deepread',
          label: '切换到精读页（分屏原文）',
          hint: 'G R',
          run: () => onNavigateDeepRead(paperId, defaultBlockId),
        },
        ...(onOpenQaHistory
          ? [
              {
                id: 'open-qa-history',
                label: '打开本篇问答记录',
                hint: '问答抽屉',
                run: onOpenQaHistory,
              },
            ]
          : []),
      )
    }

    list.push(
      {
        id: 'go-bookshelf',
        label: '返回书架首页',
        hint: '导航',
        run: onNavigateBookshelf,
      },
      {
        id: 'go-profile',
        label: '打开研究画像',
        hint: '个人视角',
        run: onNavigateProfile,
      },
    )

    if (paperId && structure) {
      for (const fig of structure.figures) {
        list.push({
          id: `fig-${fig.figure_id}`,
          label: `跳转到 ${fig.label ?? fig.figure_id}${fig.page ? ` (p.${fig.page})` : ''}`,
          hint: '原图定位',
          run: () => onNavigateDeepRead(paperId, fig.block_ids[0] ?? fig.caption_block_id ?? undefined),
        })
      }
      for (const tab of structure.tables) {
        list.push({
          id: `tab-${tab.table_id}`,
          label: `跳转到 ${tab.label ?? tab.table_id}${tab.page ? ` (p.${tab.page})` : ''}`,
          hint: '证据定位',
          run: () => onNavigateDeepRead(paperId, tab.block_id),
        })
      }
      for (const sec of structure.sections) {
        list.push({
          id: `sec-${sec.section_id}`,
          label: `跳转到章节 ${formatSectionLabel(sec)}`,
          hint: sec.page ? `p.${sec.page}` : '章节',
          run: () => onNavigateDeepRead(paperId, sec.section_id),
        })
      }
    }

    list.push({
      id: 'toggle-theme',
      label: mode === 'dark' ? '切换到亮色模式' : '切换到暗色模式',
      hint: '外观',
      run: toggleMode,
    })

    if (isMockMode && onDemoStateChange) {
      list.push(
        {
          id: 'sim-loading',
          label: '演示：AI 加载中（原文与原图照常可读）',
          hint: '状态演示',
          run: () => onDemoStateChange('loading'),
        },
        {
          id: 'sim-timeout',
          label: '演示：局部卡片模型超时（可点击重试）',
          hint: '状态演示',
          run: () => onDemoStateChange('timeout'),
        },
        {
          id: 'sim-normal',
          label: '恢复正常已加载状态',
          hint: '状态演示',
          run: () => onDemoStateChange('normal'),
        },
      )
    }

    if (PERF_PANEL_ENABLED && onOpenPerfPanel) {
      list.push({
        id: 'open-perf-panel',
        label: '性能面板（最近 20 次打点）',
        hint: '开发构建',
        run: onOpenPerfPanel,
      })
    }

    list.push({
      id: 'open-settings',
      label: '打开设置抽屉（模型 / 思考 / 模板 / 语言 / 发送记录）',
      hint: '设置',
      run: onOpenSettings,
    })

    return list
  }, [
    paperId,
    defaultBlockId,
    structure,
    isMockMode,
    mode,
    toggleMode,
    onNavigateBookshelf,
    onNavigatePanorama,
    onNavigateDeepRead,
    onNavigateProfile,
    onOpenSettings,
    onOpenQaHistory,
    onOpenPerfPanel,
    onDemoStateChange,
  ])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return actions
    return actions.filter((a) => a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q))
  }, [actions, query])

  const safeIndex = filtered.length ? Math.min(activeIndex, filtered.length - 1) : 0
  const activeOptionId = filtered[safeIndex] ? `cmd-opt-${filtered[safeIndex].id}` : undefined

  const moveIndex = (next: number) => {
    setActiveIndex(next)
    const el = itemRefs.current[next]
    el?.scrollIntoView?.({ block: 'nearest' })
  }

  const execute = (item: CommandAction) => {
    item.run()
    onClose()
  }

  return (
    <div
      className="cmd-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="cmd-panel">
        <input
          ref={inputRef}
          className="cmd-input"
          role="combobox"
          aria-expanded="true"
          aria-controls="cmd-listbox"
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          placeholder="输入命令、章节或图表名称（如 Table 1、Figure 1、暗色）..."
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActiveIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              onClose()
            } else if (e.key === 'ArrowDown' && filtered.length) {
              e.preventDefault()
              moveIndex((safeIndex + 1) % filtered.length)
            } else if (e.key === 'ArrowUp' && filtered.length) {
              e.preventDefault()
              moveIndex((safeIndex - 1 + filtered.length) % filtered.length)
            } else if (e.key === 'Enter' && filtered[safeIndex]) {
              e.preventDefault()
              execute(filtered[safeIndex])
            }
          }}
        />
        <div id="cmd-listbox" className="cmd-list" role="listbox" aria-label="命令列表">
          {filtered.map((item, idx) => (
            <button
              key={item.id}
              id={`cmd-opt-${item.id}`}
              ref={(el) => {
                itemRefs.current[idx] = el
              }}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={idx === safeIndex}
              data-active={idx === safeIndex ? 'true' : undefined}
              className="cmd-item"
              onMouseEnter={() => setActiveIndex(idx)}
              onClick={() => execute(item)}
            >
              <span>{item.label}</span>
              <span className="cmd-item-sub">{item.hint}</span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div style={{ padding: '16px 12px', color: 'var(--fg-muted)', fontSize: 14 }}>无匹配命令</div>
          )}
        </div>
        <div className="cmd-footer">
          <span>快捷键：</span>
          <span><kbd>G P</kbd> 全景</span>
          <span><kbd>G R</kbd> 精读</span>
          <span><kbd>T</kbd> 原文/PDF</span>
          <span><kbd>]</kbd> 收起右栏</span>
          <span><kbd>⌘F</kbd> 文内搜索</span>
        </div>
      </div>
    </div>
  )
}
