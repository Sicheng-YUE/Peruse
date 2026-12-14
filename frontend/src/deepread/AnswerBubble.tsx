import { useEffect, useRef, useState } from 'react'
import type { PaperBlock } from '../api/types'
import type { EgressPlan, Structure } from '../api/v02Types'
import { CitationChip } from '../components/CitationChip'
import { EgressPopover } from '../components/EgressPopover'
import { Icon } from '../components/Icon'
import { Markdown } from '../guide/Markdown'
import type { AskAction, AskMessage, AskSelection, AskThread } from '../qa/types'
import type { QaFailure, RunningAskTask } from '../qa/useQa'
import { formatBlockCitationLabel, isBlockValid } from './layout'

export interface AnswerBubbleProps {
  /** 当前展示的选区（用于新建追问草稿或最新回答） */
  selection: AskSelection
  /** 当前动作类型 */
  action: AskAction
  /** 已落库的线程（完成后展示最新一轮及历史上下文） */
  thread: AskThread | null
  /** 运行中的流式任务 */
  running: RunningAskTask | null
  /** 失败信息 */
  failure: QaFailure | null
  /** 当前研究画像名（用于个人视角标签） */
  activeProfileName: string | null
  /** selection_qa 发送计划（用于「发往何处」气泡） */
  egressPlan?: EgressPlan | null
  /** 是否初始展开追问输入框（例如点击浮条「追问」或「继续追问」） */
  showFollowupInput: boolean
  blocksById: Map<string, PaperBlock>
  structure: Structure | null
  onToggleFollowupInput: (show: boolean) => void
  onSubmitFollowup: (question: string, threadId?: string) => void
  onRetry: () => void
  onArchiveToHistory: () => void
  onClose: () => void
  onJumpToBlock: (blockId: string, originLabel: string, cellId?: string) => void
  onInvalidAnchor: (msg: string) => void
  onOpenSettings?: () => void
}

function actionHeading(action: AskAction, profileName: string | null): string {
  switch (action) {
    case 'explain':
    case 'explain_zh':
    case 'explain_en':
      return '划词解释'
    case 'translate':
      return '划词翻译'
    case 'my_direction':
      return profileName ? `结合我的方向 · 基于画像（${profileName}）` : '结合我的方向 · 个人视角'
    case 'followup':
      return '划词追问'
  }
}

function latestTurnOf(thread: AskThread | null): { user: AskMessage | null; assistant: AskMessage | null } {
  if (!thread || thread.messages.length === 0) return { user: null, assistant: null }
  let assistant: AskMessage | null = null
  let user: AskMessage | null = null
  for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
    const m = thread.messages[i]
    if (!assistant && m.role === 'assistant') assistant = m
    else if (assistant && !user && m.role === 'user') {
      user = m
      break
    }
  }
  if (!user) {
    for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
      if (thread.messages[i].role === 'user') {
        user = thread.messages[i]
        break
      }
    }
  }
  return { user, assistant }
}

/** 不可自动重试、但用户改完设置（密钥、额度、区域、模型参数）后值得再试一次的错误 */
const SETTINGS_FIXABLE = new Set(['PROVIDER_AUTH', 'PROVIDER_QUOTA', 'PROVIDER_REGION_MISMATCH', 'PROVIDER_PARAMETERS'])

/**
 * 选区旁次级回答气泡（规格 §3.3 & §4.3）：
 * - 先骨架后 SSE 流式回答
 * - 回答出处芯片走 §4.2 统一跳转
 * - 失败可重试；未配置模型可引导至设置
 * - 支持「继续追问」（同一线程）与「收进问答记录」
 * - 关闭后可从问答记录抽屉找回
 */
export function AnswerBubble({
  selection,
  action,
  thread,
  running,
  failure,
  activeProfileName,
  egressPlan = null,
  showFollowupInput,
  blocksById,
  structure,
  onToggleFollowupInput,
  onSubmitFollowup,
  onRetry,
  onArchiveToHistory,
  onClose,
  onJumpToBlock,
  onInvalidAnchor,
  onOpenSettings,
}: AnswerBubbleProps) {
  const [draft, setDraft] = useState('')
  const [thinkingOpen, setThinkingOpen] = useState(false)
  const [egressOpen, setEgressOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (showFollowupInput) {
      const id = window.setTimeout(() => inputRef.current?.focus(), 20)
      return () => window.clearTimeout(id)
    }
  }, [showFollowupInput])

  const { user: latestUser, assistant: latestAssistant } = latestTurnOf(thread)
  const effectiveAction: AskAction = running?.action ?? latestAssistant?.action ?? action
  const isPersonal = effectiveAction === 'my_direction'
  const effectiveQuote = running?.selection.text ?? latestUser?.selection?.text ?? selection.text
  const effectiveQuestion = running?.question ?? latestUser?.question ?? null

  const isRunning = Boolean(running)
  const isStreamingText = Boolean(running && running.streamingText.length > 0)
  const showSkeleton = isRunning && !isStreamingText

  // 全局失败态按线程隔离：只有属于当前气泡线程（或都没有线程，即新提问）的失败才显示
  const failureForBubble = failure && (failure.req.thread_id ?? null) === (thread?.id ?? null) ? failure : null
  const activeError = !isRunning ? (failureForBubble?.error ?? (latestAssistant?.status === 'failed' ? latestAssistant.error : null)) : null
  const finalContent = !isRunning && latestAssistant?.status === 'succeeded' ? latestAssistant.content : null
  const anchors = !isRunning && latestAssistant?.status === 'succeeded' ? latestAssistant.anchors : []
  const cellAnchors = !isRunning && latestAssistant?.status === 'succeeded' ? (latestAssistant.cell_anchors ?? []) : []
  const fallbackBlockIds = latestUser?.selection?.mapped_block_ids ?? selection.block_ids ?? []
  const displayAnchors = anchors.length > 0 ? anchors : fallbackBlockIds

  const resolveCellAnchor = (cellId: string) => {
    for (const tab of structure?.tables ?? []) {
      const cell = tab.grid?.cells.find((c) => c.cell_id === cellId)
      if (cell) {
        return {
          blockId: tab.block_id,
          label: `${tab.label ?? tab.table_id} · ${cell.recovered_text ?? cell.text}`,
        }
      }
    }
    return null
  }

  const completedTurns = thread ? thread.messages.filter((m) => m.role === 'assistant' && m.status === 'succeeded').length : 0

  const handleFollowupSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const q = draft.trim()
    if (!q || isRunning) return
    setDraft('')
    onSubmitFollowup(q, thread?.id)
  }

  return (
    <section
      className="qa-bubble"
      aria-label="划词解读与追问"
      data-testid="answer-bubble"
      data-action={effectiveAction}
      data-thread-id={thread?.id ?? running?.threadId ?? ''}
    >
      <div className="symbol-popover-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
          <span
            className={`encoding-label ${isPersonal ? 'persona' : 'fact'}`}
            style={{ margin: 0 }}
            data-testid="answer-bubble-heading"
          >
            {actionHeading(effectiveAction, activeProfileName)}
          </span>
          {completedTurns > 1 && (
            <span style={{ fontSize: 14, color: 'var(--fg-muted)' }}>共 {completedTurns} 轮</span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {egressPlan && (
            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="icon-btn"
                style={{ padding: '3px 7px' }}
                onClick={() => setEgressOpen((v) => !v)}
                aria-label="查看发往何处"
                aria-expanded={egressOpen}
                title="查看发往何处"
              >
                <Icon name="egress" size={14} />
              </button>
              <EgressPopover open={egressOpen} plan={egressPlan} onClose={() => setEgressOpen(false)} />
            </div>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ padding: '3px 7px' }}
            onClick={onClose}
            aria-label="关闭划词回答"
            data-testid="answer-bubble-close"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      <p className="qa-quote" data-testid="answer-bubble-quote">
        “{effectiveQuote.length > 220 ? `${effectiveQuote.slice(0, 220)}…` : effectiveQuote}”
      </p>

      {effectiveQuestion && (
        <div className="qa-question-line" data-testid="answer-bubble-question">
          追问：{effectiveQuestion}
        </div>
      )}

      {/* 骨架屏 → 流式 → 最终回答 / 失败态 */}
      {showSkeleton && (
        <div
          className={isPersonal ? 'block-persona' : 'block-fact'}
          data-testid="answer-bubble-skeleton"
          aria-busy="true"
        >
          <div style={{ fontSize: 14, color: 'var(--fg-muted)', marginBottom: 8 }}>
            {running?.progress?.message ?? '正在生成回答…'}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="skeleton-line" style={{ width: '92%' }} />
            <div className="skeleton-line" style={{ width: '78%' }} />
            <div className="skeleton-line" style={{ width: '60%' }} />
          </div>
        </div>
      )}

      {isStreamingText && running && (
        <div className={isPersonal ? 'block-persona' : 'block-fact'} data-testid="answer-bubble-streaming">
          {running.thinking && (
            <div style={{ marginBottom: 8 }}>
              <button
                type="button"
                className="cite-link"
                style={{ fontSize: 14 }}
                onClick={() => setThinkingOpen((v) => !v)}
              >
                {thinkingOpen ? '收起思考过程' : '查看思考过程'}
              </button>
              {thinkingOpen && (
                <div className="qa-thinking-box">{running.thinking}</div>
              )}
            </div>
          )}
          <div style={{ fontSize: 14 }}>
            <Markdown text={running.streamingText} />
          </div>
          <div style={{ fontSize: 14, color: 'var(--fg-muted)', marginTop: 6 }}>正在流式输出…</div>
        </div>
      )}

      {activeError && (
        <div className="timeout-box" role="alert" data-testid="answer-bubble-error">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="alert" size={16} />
            <span>{activeError.message}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {activeError.code === 'PROVIDER_NOT_CONFIGURED' && onOpenSettings ? (
              <button type="button" className="btn-primary" style={{ padding: '5px 12px' }} onClick={onOpenSettings}>
                去设置
              </button>
            ) : activeError.code === 'PROFILE_REQUIRED' ? (
              <a className="btn-primary" style={{ padding: '5px 12px', textDecoration: 'none' }} href="#/profile">
                去设置画像
              </a>
            ) : (
              <>
                {!activeError.retryable && SETTINGS_FIXABLE.has(activeError.code) && onOpenSettings && (
                  <button type="button" className="btn-primary" style={{ padding: '5px 12px' }} onClick={onOpenSettings}>
                    去设置
                  </button>
                )}
                {(activeError.retryable || SETTINGS_FIXABLE.has(activeError.code)) && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: '5px 10px' }}
                    onClick={onRetry}
                    data-testid="answer-bubble-retry"
                  >
                    <Icon name="retry" size={14} />
                    重试
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {finalContent && (
        <div className={isPersonal ? 'block-persona' : 'block-fact'} data-testid="answer-bubble-content">
          <div style={{ fontSize: 14 }}>
            <Markdown text={finalContent} />
          </div>
          {(displayAnchors.length > 0 || cellAnchors.length > 0) && (
            <div className="related-evidence-chips" data-testid="answer-bubble-anchors">
              {cellAnchors.map((cid) => {
                const resolved = resolveCellAnchor(cid)
                const valid = Boolean(resolved && isBlockValid(resolved.blockId, blocksById))
                return (
                  <CitationChip
                    key={`cell-${cid}`}
                    label={resolved ? resolved.label : '表格出处已失效'}
                    verification={valid ? 'verified' : 'unverified'}
                    onClick={() => {
                      if (valid && resolved) onJumpToBlock(resolved.blockId, '划词回答表格出处', cid)
                    }}
                    onUnverifiedClick={() => onInvalidAnchor('该表格单元格出处已失效（待核对），无法跳转')}
                  />
                )
              })}
              {displayAnchors.map((bid) => {
                const valid = isBlockValid(bid, blocksById)
                return (
                  <CitationChip
                    key={bid}
                    label={valid ? formatBlockCitationLabel(bid, blocksById, structure, '出处') : '出处已失效'}
                    verification={valid ? 'verified' : 'unverified'}
                    onClick={() => {
                      if (valid) onJumpToBlock(bid, '划词回答出处')
                    }}
                    onUnverifiedClick={() => onInvalidAnchor('该回答出处锚点已失效（待核对），无法跳转')}
                  />
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 追问表单：首次点击「追问」或点击「继续追问」时展示 */}
      {showFollowupInput && (
        <form className="qa-input-row" onSubmit={handleFollowupSubmit} data-testid="answer-bubble-followup-form">
          <input
            ref={inputRef}
            className="qa-input"
            aria-label="追问问题"
            placeholder={thread ? '继续针对这段内容追问…' : '输入关于选中片段的追问…'}
            value={draft}
            disabled={isRunning}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button
            type="submit"
            className="btn-primary"
            style={{ padding: '6px 12px' }}
            disabled={isRunning || !draft.trim()}
            data-testid="answer-bubble-followup-submit"
          >
            发送
          </button>
        </form>
      )}

      {/* 底部操作条：继续追问 / 收进问答记录 */}
      {!isRunning && (finalContent || thread) && (
        <div className="qa-bubble-actions">
          {!showFollowupInput && (
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '4px 10px', fontSize: 14 }}
              onClick={() => onToggleFollowupInput(true)}
              data-testid="answer-bubble-continue"
            >
              继续追问
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
            style={{ padding: '4px 10px', fontSize: 14 }}
            onClick={onArchiveToHistory}
            data-testid="answer-bubble-archive"
          >
            收进问答记录
          </button>
        </div>
      )}
    </section>
  )
}
