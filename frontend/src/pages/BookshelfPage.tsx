import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { useApi } from '../api/context'
import { presentError, toApiError } from '../api/errors'
import { precheckFile } from '../api/http'
import type { ApiError, TaskProgress } from '../api/types'
import type { PaperV2 } from '../api/v02Types'
import { Icon } from '../components/Icon'
import { ShelfMarginalia } from '../components/PaperMargins'
import { useFocusTrap } from '../lib/focus'
import { formatCardsStatus, progressPercent } from '../lib/shelfFormat'

export interface BookshelfPageProps {
  papers: PaperV2[]
  loading?: boolean
  activeProfileName?: string | null
  addModalOpen: boolean
  taskProgressByPaper?: Record<string, TaskProgress>
  taskErrorByPaper?: Record<string, ApiError>
  onCloseAddModal: () => void
  onOpenPanorama: (paperId: string) => void
  onOpenPdf: (paperId: string) => void
  onOpenProfile?: () => void
  onContinueLast: (paperId: string, blockId?: string, view?: 'panorama' | 'deepread') => void
  onImportStarted?: (paperId: string, taskId: string, autoOpenOnDone: boolean) => void
  onRetryImport?: (taskId: string, paperId: string) => void
  onRenamePaper?: (paperId: string, title: string) => Promise<void>
  onDeletePaper?: (paperId: string) => Promise<void>
  onExportPaper?: (paperId: string) => Promise<void>
  onReplaySplash?: () => void
  onNotify: (msg: string) => void
}

function formatLastOpened(iso: string | null): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const diffMin = Math.floor((Date.now() - t) / 60_000)
  if (diffMin < 1) return '刚刚阅读'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 7) return `${diffDay} 天前`
  return new Date(t).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

function formatAuthorsYear(paper: PaperV2): string {
  const parts: string[] = []
  if (paper.metadata.authors.length > 0) {
    const shown = paper.metadata.authors.slice(0, 2).join(', ')
    parts.push(paper.metadata.authors.length > 2 ? `${shown} 等` : shown)
  }
  if (paper.metadata.year) parts.push(String(paper.metadata.year))
  return parts.join(' · ')
}

export function BookshelfPage({
  papers,
  loading = false,
  activeProfileName,
  addModalOpen,
  taskProgressByPaper = {},
  taskErrorByPaper = {},
  onCloseAddModal,
  onOpenPanorama,
  onOpenPdf,
  onOpenProfile,
  onContinueLast,
  onImportStarted,
  onRetryImport,
  onRenamePaper,
  onDeletePaper,
  onExportPaper,
  onReplaySplash,
  onNotify,
}: BookshelfPageProps) {
  const client = useApi()
  const isMock = client.kind === 'mock'
  const [dragging, setDragging] = useState(false)
  const [dropNotice, setDropNotice] = useState<string | null>(null)
  const [arxivInput, setArxivInput] = useState('')
  const [inputError, setInputError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [sortBy, setSortBy] = useState<'recent' | 'created' | 'progress'>('recent')
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [editingPaperId, setEditingPaperId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [busyPaperId, setBusyPaperId] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const addModalRef = useRef<HTMLDivElement>(null)
  const arxivInputRef = useRef<HTMLInputElement>(null)
  const dragCounter = useRef(0)
  useFocusTrap(addModalRef, addModalOpen)

  useEffect(() => {
    if (!openMenuId) return
    const close = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (!target?.closest('[data-paper-menu]')) setOpenMenuId(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuId(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [openMenuId])

  useEffect(() => {
    if (!addModalOpen) return
    const prev = document.activeElement as HTMLElement | null
    arxivInputRef.current?.focus()
    return () => {
      prev?.focus?.()
    }
  }, [addModalOpen])

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filteredPapers = (normalizedQuery
    ? papers.filter((p) => {
        const hay = `${p.metadata.title} ${p.metadata.authors.join(' ')} ${p.shelf.tldr ?? ''} ${p.metadata.abstract ?? ''} ${p.metadata.arxiv_id ?? ''}`.toLowerCase()
        return hay.includes(normalizedQuery)
      })
    : papers
  ).slice().sort((a, b) => {
    if (sortBy === 'progress') return (b.shelf.progress ?? 0) - (a.shelf.progress ?? 0)
    if (sortBy === 'created') return Date.parse(b.created_at) - Date.parse(a.created_at)
    const ta = a.shelf.last_opened_at ? Date.parse(a.shelf.last_opened_at) : Date.parse(a.created_at)
    const tb = b.shelf.last_opened_at ? Date.parse(b.shelf.last_opened_at) : Date.parse(b.created_at)
    return tb - ta
  })

  const primary = viewMode === 'grid' && !normalizedQuery && sortBy === 'recent' ? (filteredPapers[0] ?? null) : null
  const others = primary ? filteredPapers.slice(1) : filteredPapers
  const resumePaper = papers.find((p) => p.status === 'succeeded' && p.shelf.resume) ?? null
  const showContinueBanner = Boolean(resumePaper && (!primary || resumePaper.id !== primary.id))
  const isExampleProfile = Boolean(activeProfileName && activeProfileName.includes('示例'))

  const uploadLocalFile = async (file: File, closeModal = false, autoOpen = true) => {
    const pre = precheckFile(file)
    if (pre) {
      if (closeModal) setInputError(pre.message)
      else setDropNotice(pre.message)
      onNotify(pre.message)
      return false
    }
    setDropNotice(null)
    setInputError(null)
    setSubmitting(true)
    try {
      const accepted = await client.uploadPaper(file)
      onImportStarted?.(accepted.paper_id, accepted.task_id, autoOpen)
      onNotify(`已接收「${file.name}」，正在解析…`)
      if (closeModal) onCloseAddModal()
      return true
    } catch (err) {
      const msg = presentError(toApiError(err)).title
      if (closeModal) setInputError(msg)
      else setDropNotice(msg)
      onNotify(msg)
      return false
    } finally {
      setSubmitting(false)
    }
  }

  const handleDropFilesRef = useRef<(files: File[]) => void>(() => {})
  useEffect(() => {
    handleDropFilesRef.current = (files: File[]) => {
      if (files.length === 0) return
      if (files.length === 1) {
        void uploadLocalFile(files[0], false, true)
        return
      }
      void (async () => {
        let acceptedCount = 0
        for (const file of files) {
          if (await uploadLocalFile(file, false, false)) {
            acceptedCount += 1
          }
        }
        if (acceptedCount > 1) {
          onNotify(`已批量提交 ${acceptedCount} 篇论文解析`)
        }
      })()
    }
  })

  // Whole-window drag & drop (bound once on mount; supports single & multi-file drops)
  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
      dragCounter.current += 1
      setDragging(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return
      e.preventDefault()
    }
    const onDragLeave = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return
      dragCounter.current = Math.max(0, dragCounter.current - 1)
      if (dragCounter.current === 0) setDragging(false)
    }
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      dragCounter.current = 0
      setDragging(false)
      const dropped = Array.from(e.dataTransfer?.files ?? [])
      if (dropped.length > 0) {
        handleDropFilesRef.current(dropped)
      }
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [])

  const submitRename = async (paperId: string) => {
    const trimmed = editingTitle.trim()
    if (!trimmed || !onRenamePaper) {
      setEditingPaperId(null)
      return
    }
    setBusyPaperId(paperId)
    try {
      await onRenamePaper(paperId, trimmed)
      setEditingPaperId(null)
    } catch (err) {
      onNotify(`修改标题失败：${toApiError(err).message}`)
    } finally {
      setBusyPaperId(null)
    }
  }

  const submitDelete = async (paperId: string) => {
    if (!onDeletePaper) return
    setBusyPaperId(paperId)
    try {
      await onDeletePaper(paperId)
      setConfirmDeleteId(null)
    } catch (err) {
      onNotify(`删除失败：${toApiError(err).message}`)
    } finally {
      setBusyPaperId(null)
    }
  }

  const renderPaperOverflow = (paper: PaperV2) => {
    if (!onRenamePaper && !onDeletePaper && !onExportPaper) return null
    const isBusy = busyPaperId === paper.id
    const menuOpen = openMenuId === paper.id
    return (
      <div className="overflow-menu-wrap" data-paper-menu data-testid={`paper-tools-${paper.id}`}>
        <button
          type="button"
          className="icon-btn icon-btn-square paper-more-btn"
          aria-label={`更多操作：${paper.metadata.title}`}
          aria-expanded={menuOpen}
          disabled={isBusy}
          onClick={(e) => {
            e.stopPropagation()
            setOpenMenuId(menuOpen ? null : paper.id)
            setConfirmDeleteId(null)
          }}
        >
          <Icon name="more" size={16} />
        </button>
        {menuOpen && (
          <div className="overflow-menu" role="menu">
            {onRenamePaper && (
              <button
                type="button"
                role="menuitem"
                className="overflow-menu-item"
                onClick={() => {
                  setEditingPaperId(paper.id)
                  setEditingTitle(paper.metadata.title)
                  setOpenMenuId(null)
                  setConfirmDeleteId(null)
                }}
              >
                修改标题
              </button>
            )}
            {onExportPaper && paper.status === 'succeeded' && (
              <button
                type="button"
                role="menuitem"
                className="overflow-menu-item"
                onClick={() => {
                  setOpenMenuId(null)
                  void onExportPaper(paper.id)
                }}
              >
                导出 Markdown 笔记
              </button>
            )}
            {onDeletePaper &&
              (confirmDeleteId === paper.id ? (
                <button
                  type="button"
                  role="menuitem"
                  className="overflow-menu-item danger"
                  disabled={isBusy}
                  onClick={() => {
                    setOpenMenuId(null)
                    void submitDelete(paper.id)
                  }}
                  data-testid={`confirm-delete-${paper.id}`}
                >
                  {isBusy ? '删除中…' : '再次点击确认删除'}
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="overflow-menu-item danger"
                  onClick={() => setConfirmDeleteId(paper.id)}
                  data-testid={`delete-paper-${paper.id}`}
                >
                  删除论文
                </button>
              ))}
          </div>
        )}
      </div>
    )
  }

  const renderPaperSummary = (paper: PaperV2, className?: string) => {
    if (paper.shelf.tldr) {
      return (
        <p className={`shelf-summary shelf-summary-tldr ${className ?? ''}`.trim()}>
          <span className="shelf-tldr-badge">主旨</span>
          {paper.shelf.tldr}
        </p>
      )
    }
    if (paper.metadata.abstract) {
      return <p className={`shelf-summary shelf-summary-clamp ${className ?? ''}`.trim()}>{paper.metadata.abstract}</p>
    }
    return null
  }

  const renderTitleOrEditor = (paper: PaperV2, headingTag: 'h2' | 'h3') => {
    if (editingPaperId === paper.id) {
      return (
        <form
          style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 8px' }}
          onSubmit={(e) => {
            e.preventDefault()
            void submitRename(paper.id)
          }}
        >
          <input
            aria-label="编辑论文标题"
            className="qa-input"
            value={editingTitle}
            disabled={busyPaperId === paper.id}
            onChange={(e) => setEditingTitle(e.target.value)}
            autoFocus
          />
          <button type="submit" className="btn-primary" disabled={busyPaperId === paper.id || !editingTitle.trim()}>
            保存
          </button>
          <button type="button" className="btn-ghost" onClick={() => setEditingPaperId(null)}>
            取消
          </button>
        </form>
      )
    }
    return headingTag === 'h2' ? <h2>{paper.metadata.title}</h2> : <h3>{paper.metadata.title}</h3>
  }

  const handleArxivSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const val = arxivInput.trim()
    if (!val) {
      setInputError('请输入 arXiv 链接或编号，例如 1706.03762')
      return
    }
    setInputError(null)
    setSubmitting(true)
    try {
      const accepted = await client.importArxiv(val)
      setArxivInput('')
      onCloseAddModal()
      onImportStarted?.(accepted.paper_id, accepted.task_id, true)
      onNotify(`已提交 arXiv「${val}」，正在获取与解析…`)
    } catch (err) {
      const apiErr = toApiError(err)
      const presented = presentError(apiErr)
      setInputError(`${presented.title}${presented.hint ? `：${presented.hint}` : ''}`)
    } finally {
      setSubmitting(false)
    }
  }

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) {
      void uploadLocalFile(file, true)
    }
  }

  const renderStatusBlock = (paper: PaperV2) => {
    if (paper.status === 'queued' || paper.status === 'running') {
      const prog = taskProgressByPaper[paper.id]
      return (
        <div className="block-fact" style={{ marginBottom: 14 }}>
          <div className="encoding-label fact">导入解析中</div>
          <div style={{ fontSize: 14, color: 'var(--fg-secondary)' }}>
            {prog?.message ?? (paper.status === 'queued' ? '排队中，即将开始解析…' : '正在解析版面与结构…')}
          </div>
          {paper.viewer_ready && (
            <div style={{ marginTop: 10 }}>
              <button type="button" className="btn-primary" onClick={() => onOpenPdf(paper.id)}>
                先读 PDF 原版
                <Icon name="arrow-right" size={14} />
              </button>
            </div>
          )}
        </div>
      )
    }
    if (paper.status === 'failed') {
      const taskErr = taskErrorByPaper[paper.id]
      const errText = taskErr ? presentError(taskErr).title : '解析失败'
      return (
        <div className="block-unverified" style={{ marginBottom: 14 }} role="alert">
          <div className="encoding-label unverified">解析失败</div>
          <div style={{ fontSize: 14, color: 'var(--warn-text)' }}>{errText}</div>
          {(!taskErr || taskErr.retryable) && onRetryImport && (
            <div style={{ marginTop: 10 }}>
              <button type="button" className="btn-ghost" onClick={() => onRetryImport(paper.task_id, paper.id)}>
                <Icon name="retry" size={14} />
                重试解析
              </button>
            </div>
          )}
        </div>
      )
    }
    return null
  }

  const progressPct = progressPercent(primary?.shelf.progress)
  const resumeLabel = primary?.shelf.resume?.page
    ? `上次停在第 ${primary.shelf.resume.page} 页`
    : primary?.shelf.resume
      ? '继续上次阅读'
      : '尚未开始阅读'

  const readyPaperCount = papers.filter((p) => p.status === 'succeeded').length

  return (
    <>
      <ShelfMarginalia
        paperCount={papers.length}
        readyCount={readyPaperCount}
        onReplaySplash={onReplaySplash}
      />
      <main className="bookshelf-shell xw-page-enter">
        <header className="bookshelf-header">
        <div className="bookshelf-header-left">
          <h1>我的书架</h1>
          <div className="bookshelf-sub-row">
            {activeProfileName && (
              <button
                type="button"
                className={`shelf-profile-pill${isExampleProfile ? ' is-example' : ''}`}
                onClick={onOpenProfile}
                title="点击管理或切换研究画像"
              >
                <span className="shelf-profile-dot" />
                <span>
                  {isExampleProfile ? `${activeProfileName} · 点击替换为你的方向` : `研究画像：${activeProfileName}`}
                </span>
              </button>
            )}
            <span className="bookshelf-sub">拖入本地 PDF / DOCX 即可导入</span>
          </div>
        </div>
        {papers.length > 1 && (
          <div className="bookshelf-controls">
            <div className="shelf-search-wrap">
              <Icon name="search" size={14} className="shelf-search-icon" />
              <input
                type="search"
                aria-label="筛选书架论文"
                className="qa-input shelf-search-input"
                placeholder="搜索标题、作者或 arXiv…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                data-testid="shelf-search-input"
              />
            </div>
            <select
              aria-label="论文排序"
              className="setting-select shelf-sort-select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'recent' | 'created' | 'progress')}
            >
              <option value="recent">最近阅读</option>
              <option value="created">最近导入</option>
              <option value="progress">阅读进度</option>
            </select>
            <div className="segmented" role="tablist" aria-label="书架视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'grid'}
                aria-label="卡片视图"
                title="卡片视图"
                className="segmented-item shelf-view-btn"
                onClick={() => setViewMode('grid')}
              >
                <Icon name="grid" size={14} />
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'list'}
                aria-label="列表视图"
                title="紧凑列表视图"
                className="segmented-item shelf-view-btn"
                onClick={() => setViewMode('list')}
              >
                <Icon name="list" size={14} />
              </button>
            </div>
          </div>
        )}
      </header>

      {dropNotice && (
        <div className="block-unverified" style={{ marginBottom: 20 }} role="alert">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ fontSize: 14, color: 'var(--warn-text)' }}>{dropNotice}</span>
            <button type="button" className="btn-ghost" onClick={() => setDropNotice(null)}>
              知道了
            </button>
          </div>
        </div>
      )}

      {loading && papers.length === 0 && (
        <section className="featured-paper" aria-label="加载书架">
          <div className="skeleton-line" style={{ height: 180, width: '100%' }} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="skeleton-line" style={{ width: '40%' }} />
            <div className="skeleton-line" style={{ width: '90%' }} />
            <div className="skeleton-line" style={{ width: '75%' }} />
          </div>
        </section>
      )}

      {!loading && papers.length === 0 && (
        <section className="drop-hint-bar" aria-label="空书架">
          <div className="drop-hint-left">
            <Icon name="upload" size={20} />
            <span>书架还没有论文：拖入 PDF / DOCX，或点击右上角「添加论文」粘贴 arXiv 链接。</span>
          </div>
        </section>
      )}

      {!loading && papers.length > 0 && filteredPapers.length === 0 && (
        <section className="drop-hint-bar" aria-label="筛选结果为空">
          <div className="drop-hint-left">
            <span>没有匹配「{searchQuery.trim()}」的论文。</span>
          </div>
          <button type="button" className="btn-ghost" onClick={() => setSearchQuery('')}>
            清空筛选
          </button>
        </section>
      )}

      {showContinueBanner && resumePaper && (
        <div className="continue-banner" role="region" aria-label="继续上次阅读">
          <span>
            继续读《{resumePaper.metadata.title}》 ·{' '}
            {resumePaper.shelf.resume?.page ? `第 ${resumePaper.shelf.resume.page} 页` : '上次位置'}
          </span>
          <button
            type="button"
            className="cite-link"
            onClick={() =>
              onContinueLast(
                resumePaper.id,
                resumePaper.shelf.resume?.block_id ?? undefined,
                resumePaper.shelf.resume?.view,
              )
            }
          >
            回到上次位置 →
          </button>
        </div>
      )}

      {primary && (
        <section className="featured-paper" aria-label="上次正在阅读的论文">
          <div
            className="featured-preview"
            role="button"
            tabIndex={0}
            onClick={() => {
              if (primary.status === 'succeeded') onOpenPanorama(primary.id)
              else if (primary.viewer_ready) onOpenPdf(primary.id)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                if (primary.status === 'succeeded') onOpenPanorama(primary.id)
                else if (primary.viewer_ready) onOpenPdf(primary.id)
              }
            }}
          >
            {primary.shelf.cover_url ? (
              <img src={primary.shelf.cover_url} alt={`${primary.metadata.title} 核心原图`} />
            ) : (
              <div style={{ padding: '48px 16px', textAlign: 'center', color: 'var(--fg-muted)' }}>
                {primary.status === 'succeeded' ? '暂无核心原图缩略图' : '导入解析中…'}
              </div>
            )}
            <div className="featured-preview-caption">
              {primary.status === 'succeeded'
                ? '核心原图预览（点击打开全景）'
                : primary.viewer_ready
                  ? '点击先读 PDF 原版'
                  : '等待预览生成'}
            </div>
          </div>

          <div className="featured-body">
            <div className="paper-card-top-row">
              <div className="featured-meta">
                {[
                  formatAuthorsYear(primary),
                  primary.metadata.page_count ? `${primary.metadata.page_count} 页` : null,
                  formatLastOpened(primary.shelf.last_opened_at),
                  formatCardsStatus(primary),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {renderPaperOverflow(primary)}
            </div>
            {renderTitleOrEditor(primary, 'h2')}
            {renderPaperSummary(primary, 'featured-oneliner')}

            {renderStatusBlock(primary)}

            {primary.status === 'succeeded' && (
              <>
                <div className="progress-row">
                  <div className="progress-label">
                    <span>{resumeLabel}</span>
                    <strong>{progressPct}%</strong>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${progressPct}%` }} />
                  </div>
                </div>

                <div className="featured-actions">
                  {primary.shelf.resume ? (
                    <>
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() =>
                          onContinueLast(
                            primary.id,
                            primary.shelf.resume?.block_id ?? undefined,
                            primary.shelf.resume?.view,
                          )
                        }
                      >
                        继续上次
                        <Icon name="arrow-right" size={15} />
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => onOpenPanorama(primary.id)}>
                        查看 30 秒全景
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn-primary" onClick={() => onOpenPanorama(primary.id)}>
                      先看 30 秒全景
                      <Icon name="arrow-right" size={15} />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {others.length > 0 && (
        <section className="recent-section" aria-label="其他最近论文">
          {primary && <h2>书架论文（{others.length}）</h2>}
          <div className={viewMode === 'list' ? 'shelf-compact-list' : 'recent-list'}>
            {others.map((item) => {
              const pct = progressPercent(item.shelf.progress)
              const metaParts = [
                formatAuthorsYear(item),
                item.metadata.page_count ? `${item.metadata.page_count} 页` : item.source_type.toUpperCase(),
                formatLastOpened(item.shelf.last_opened_at),
                formatCardsStatus(item),
              ].filter(Boolean)

              if (viewMode === 'list') {
                return (
                  <article key={item.id} className="shelf-list-row">
                    <div className="shelf-list-main">
                      <div className="paper-card-top-row">
                        <div className="featured-meta" style={{ marginBottom: 4 }}>{metaParts.join(' · ')}</div>
                      </div>
                      {renderTitleOrEditor(item, 'h3')}
                      {renderPaperSummary(item)}
                      {renderStatusBlock(item)}
                    </div>
                    <div className="shelf-list-side">
                      {item.status === 'succeeded' && (
                        <>
                          <span className="shelf-list-pct">{pct}%</span>
                          {item.shelf.resume ? (
                            <button
                              type="button"
                              className="btn-primary"
                              onClick={() =>
                                onContinueLast(
                                  item.id,
                                  item.shelf.resume?.block_id ?? undefined,
                                  item.shelf.resume?.view,
                                )
                              }
                            >
                              继续
                            </button>
                          ) : (
                            <button type="button" className="btn-primary" onClick={() => onOpenPanorama(item.id)}>
                              全景
                            </button>
                          )}
                          {item.shelf.resume && (
                            <button type="button" className="btn-ghost" onClick={() => onOpenPanorama(item.id)}>
                              全景
                            </button>
                          )}
                        </>
                      )}
                      {renderPaperOverflow(item)}
                    </div>
                  </article>
                )
              }

              return (
                <article key={item.id} className="recent-item">
                  <div className="recent-item-top">
                    <div
                      className="recent-cover-frame"
                      role="button"
                      tabIndex={0}
                      onClick={() => item.status === 'succeeded' && onOpenPanorama(item.id)}
                      onKeyDown={(e) => {
                        if ((e.key === 'Enter' || e.key === ' ') && item.status === 'succeeded') {
                          e.preventDefault()
                          onOpenPanorama(item.id)
                        }
                      }}
                    >
                      {item.shelf.cover_url ? (
                        <img
                          src={item.shelf.cover_url}
                          alt={`${item.metadata.title} 封面`}
                        />
                      ) : (
                        <span className="recent-cover-placeholder">
                          {item.source_type.toUpperCase()}
                          {item.metadata.page_count ? ` · ${item.metadata.page_count} 页` : ''}
                        </span>
                      )}
                    </div>
                    <div className="paper-card-top-row">
                      <div className="featured-meta">{metaParts.join(' · ')}</div>
                      {renderPaperOverflow(item)}
                    </div>
                    {renderTitleOrEditor(item, 'h3')}
                    {renderPaperSummary(item)}
                  </div>
                  <div className="recent-item-foot">
                    {renderStatusBlock(item)}
                    {item.status === 'succeeded' && (
                      <>
                        <div className="progress-label">
                          <span>{item.shelf.resume?.page ? `上次停在第 ${item.shelf.resume.page} 页` : '尚未开始'}</span>
                          <span>{pct}%</span>
                        </div>
                        <div className="progress-track" style={{ marginBottom: 12 }}>
                          <div className="progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
                          {item.shelf.resume ? (
                            <>
                              <button
                                type="button"
                                className="btn-primary"
                                onClick={() =>
                                  onContinueLast(
                                    item.id,
                                    item.shelf.resume?.block_id ?? undefined,
                                    item.shelf.resume?.view,
                                  )
                                }
                              >
                                继续上次
                              </button>
                              <button type="button" className="btn-ghost" onClick={() => onOpenPanorama(item.id)}>
                                打开全景
                              </button>
                            </>
                          ) : (
                            <button type="button" className="btn-primary" onClick={() => onOpenPanorama(item.id)}>
                              先看 30 秒全景
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        </section>
      )}

      <div className="drop-hint-bar">
        <div className="drop-hint-left">
          <Icon name="upload" size={18} />
          <span>将本地 PDF / DOCX 拖到窗口任意位置即可导入，或点击顶栏「添加论文」粘贴 arXiv 链接</span>
        </div>
        {isMock && (
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onNotify('Mock 演示：拖入本地 PDF 后将自动解析并打开全景页')}
          >
            模拟拖入演示
          </button>
        )}
      </div>

      {dragging && (
        <div className="drop-overlay">
          <div className="drop-overlay-inner">
            <Icon name="upload" size={28} />
            <h2 style={{ margin: '12px 0 8px', fontSize: 20 }}>松开即可导入本地论文</h2>
            <p style={{ margin: 0, color: 'var(--fg-secondary)' }}>
              支持 .pdf 与 .docx，导入后立即开放原版阅读并提取原图结构
            </p>
          </div>
        </div>
      )}

      {addModalOpen && (
        <div
          className="add-popover-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="添加论文"
          onClick={(e) => {
            if (e.target === e.currentTarget) onCloseAddModal()
          }}
        >
          <div ref={addModalRef} className="add-popover-panel">
            <div className="drawer-header" style={{ paddingBottom: 10 }}>
              <h2>添加论文</h2>
              <button
                type="button"
                className="icon-btn icon-btn-square"
                onClick={onCloseAddModal}
                aria-label="关闭添加论文"
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <form onSubmit={handleArxivSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="setting-label" htmlFor="arxiv-input">
                粘贴 arXiv 链接或 ID
              </label>
              <input
                ref={arxivInputRef}
                id="arxiv-input"
                className="qa-input"
                placeholder="例如：1706.03762 或 https://arxiv.org/abs/1706.03762"
                value={arxivInput}
                disabled={submitting}
                onChange={(e) => {
                  setArxivInput(e.target.value)
                  if (inputError) setInputError(null)
                }}
              />
              {inputError && (
                <div style={{ fontSize: 14, color: 'var(--warn-text)' }} role="alert">
                  {inputError}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 4 }}>
                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".pdf,.docx"
                    style={{ display: 'none' }}
                    onChange={handleFileInputChange}
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={submitting}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Icon name="upload" size={14} />
                    选择本地 PDF/DOCX
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 10 }}>
                  <button type="button" className="btn-ghost" onClick={onCloseAddModal}>
                    取消
                  </button>
                  <button type="submit" className="btn-primary" disabled={submitting}>
                    {submitting ? '导入中…' : '导入 arXiv'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </main>
    </>
  )
}
