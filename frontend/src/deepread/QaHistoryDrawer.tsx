import { useEffect, useRef } from 'react'
import { useFocusTrap } from '../lib/focus'
import type { PaperBlock } from '../api/types'
import type { Structure } from '../api/v02Types'
import { CitationChip } from '../components/CitationChip'
import { Icon } from '../components/Icon'
import { Markdown } from '../guide/Markdown'
import type { AskAction, AskMessage, AskThread } from '../qa/types'
import { formatBlockCitationLabel, isBlockValid } from './layout'

export interface QaHistoryDrawerProps {
  open: boolean
  threads: AskThread[]
  loading?: boolean
  activeProfileName: string | null
  blocksById: Map<string, PaperBlock>
  structure: Structure | null
  onClose: () => void
  onContinueThread: (thread: AskThread) => void
  onRetryTurn?: (thread: AskThread, userMsg: AskMessage, assistantMsg: AskMessage) => void
  onJumpToBlock: (blockId: string, originLabel: string, cellId?: string) => void
  onInvalidAnchor: (msg: string) => void
}

const ACTION_BADGE: Record<AskAction, string> = {
  explain: '解释',
  translate: '翻译',
  followup: '追问',
  my_direction: '结合我的方向',
  explain_zh: '中文解释',
  explain_en: 'Explain in EN',
}

function formatShortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

interface ThreadTurn {
  user: AskMessage
  assistant: AskMessage | null
}

function groupTurns(messages: AskMessage[]): ThreadTurn[] {
  const turns: ThreadTurn[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (m.role === 'user') {
      const next = messages[i + 1]
      if (next && next.role === 'assistant') {
        turns.push({ user: m, assistant: next })
        i += 1
      } else {
        turns.push({ user: m, assistant: null })
      }
    }
  }
  return turns
}

/**
 * 本篇问答记录抽屉（规格 §3.3 & §3.4）：
 * - 不常驻，从焦点栏底部或 ⌘K 打开
 * - 展示持久化于后端 GET /api/papers/{id}/threads 的全部线程（重启后仍在）
 * - 支持查看回答、点击 §4.2 出处芯片跳转、继续追问同一线程
 */
export function QaHistoryDrawer({
  open,
  threads,
  loading = false,
  activeProfileName,
  blocksById,
  structure,
  onClose,
  onContinueThread,
  onRetryTurn,
  onJumpToBlock,
  onInvalidAnchor,
}: QaHistoryDrawerProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useFocusTrap(panelRef, open)

  useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => closeBtnRef.current?.focus({ preventScroll: true }), 20)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(id)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="本篇问答记录"
      data-testid="qa-history-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div ref={panelRef} tabIndex={-1} className="drawer-panel qa-history-panel">
        <div className="drawer-head">
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>本篇问答记录</h2>
            <div style={{ fontSize: 14, color: 'var(--fg-muted)', marginTop: 2 }}>
              共 {threads.length} 个线程 · 重启后自动保留
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-btn icon-btn-square"
            onClick={onClose}
            aria-label="关闭问答记录"
            data-testid="qa-history-close"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="drawer-body">
          {loading && threads.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="skeleton-line" style={{ width: '85%' }} />
              <div className="skeleton-line" style={{ width: '65%' }} />
            </div>
          ) : threads.length === 0 ? (
            <div className="qa-history-empty" data-testid="qa-history-empty">
              暂无问答记录。在左侧排版原文或 PDF 文本层中划词（≥ 2 个字符），选择「解释 / 翻译 / 追问 / 结合我的方向」即可开始。
            </div>
          ) : (
            <div className="qa-thread-list" data-testid="qa-thread-list">
              {threads.map((thread) => {
                const turns = groupTurns(thread.messages)
                return (
                  <article key={thread.id} className="qa-thread-card" data-testid={`qa-thread-${thread.id}`}>
                    <div className="qa-thread-head">
                      <div className="qa-thread-title" title={thread.title}>
                        “{thread.title}”
                      </div>
                      <span className="qa-thread-time">{formatShortTime(thread.updated_at)}</span>
                    </div>

                    <div className="qa-thread-turns">
                      {turns.map(({ user, assistant }) => {
                        const isPersonal = user.action === 'my_direction'
                        const anchors =
                          assistant?.status === 'succeeded' && assistant.anchors.length > 0
                            ? assistant.anchors
                            : (user.selection?.mapped_block_ids ?? [])
                        const cellAnchors =
                          assistant?.status === 'succeeded' ? (assistant.cell_anchors ?? []) : []
                        return (
                          <div key={user.id} className="qa-thread-turn">
                            <div className="qa-turn-meta">
                              <span
                                className={`encoding-label ${isPersonal ? 'persona' : 'fact'}`}
                                style={{ margin: 0 }}
                              >
                                {ACTION_BADGE[user.action]}
                                {isPersonal && activeProfileName ? ` · ${activeProfileName}` : ''}
                              </span>
                              {user.question && (
                                <span className="qa-turn-question">追问：{user.question}</span>
                              )}
                            </div>

                            {assistant?.status === 'succeeded' && assistant.content && (
                              <div className={isPersonal ? 'block-persona' : 'block-fact'}>
                                <div style={{ fontSize: 14 }}>
                                  <Markdown text={assistant.content} />
                                </div>
                                {(anchors.length > 0 || cellAnchors.length > 0) && (
                                  <div className="related-evidence-chips">
                                    {cellAnchors.map((cid) => {
                                      const tab = structure?.tables.find((t) =>
                                        t.grid?.cells.some((c) => c.cell_id === cid),
                                      )
                                      const cell = tab?.grid?.cells.find((c) => c.cell_id === cid)
                                      const valid = Boolean(tab && cell && isBlockValid(tab.block_id, blocksById))
                                      return (
                                        <CitationChip
                                          key={`${user.id}-cell-${cid}`}
                                          label={
                                            tab && cell
                                              ? `${tab.label ?? tab.table_id} · ${cell.recovered_text ?? cell.text}`
                                              : '表格出处已失效'
                                          }
                                          verification={valid ? 'verified' : 'unverified'}
                                          onClick={() => {
                                            if (valid && tab) {
                                              onClose()
                                              onJumpToBlock(tab.block_id, '问答记录表格出处', cid)
                                            }
                                          }}
                                          onUnverifiedClick={() =>
                                            onInvalidAnchor('该表格单元格出处已失效（待核对），无法跳转')
                                          }
                                        />
                                      )
                                    })}
                                    {anchors.map((bid) => {
                                      const valid = isBlockValid(bid, blocksById)
                                      return (
                                        <CitationChip
                                          key={`${user.id}-${bid}`}
                                          label={
                                            valid
                                              ? formatBlockCitationLabel(bid, blocksById, structure, '出处')
                                              : '出处已失效'
                                          }
                                          verification={valid ? 'verified' : 'unverified'}
                                          onClick={() => {
                                            if (valid) {
                                              onClose()
                                              onJumpToBlock(bid, '问答记录出处')
                                            }
                                          }}
                                          onUnverifiedClick={() =>
                                            onInvalidAnchor('该回答出处锚点已失效（待核对），无法跳转')
                                          }
                                        />
                                      )
                                    })}
                                  </div>
                                )}
                              </div>
                            )}

                            {assistant?.status === 'failed' && (
                              <div className="timeout-box">
                                <span>{assistant.error?.message ?? '回答生成失败'}</span>
                                {onRetryTurn && assistant.task_id && assistant.error?.retryable && (
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    style={{ padding: '4px 10px' }}
                                    onClick={() => {
                                      onClose()
                                      onRetryTurn(thread, user, assistant)
                                    }}
                                  >
                                    <Icon name="retry" size={14} />
                                    重试
                                  </button>
                                )}
                              </div>
                            )}

                            {assistant && (assistant.status === 'pending' || assistant.status === 'running') && (
                              <div style={{ fontSize: 14, color: 'var(--fg-muted)' }}>回答生成中…</div>
                            )}
                          </div>
                        )
                      })}
                    </div>

                    <div className="qa-thread-foot">
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ padding: '4px 10px', fontSize: 14 }}
                        onClick={() => {
                          onClose()
                          onContinueThread(thread)
                        }}
                        data-testid={`qa-thread-continue-${thread.id}`}
                      >
                        继续追问此线程
                      </button>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
