import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AdaptiveWorkspacePlan } from '../api/adaptiveTypes'
import { useApi } from '../api/context'
import { isAbortError, toApiError } from '../api/errors'
import type { ApiError, BBox, NormalizedPaperDoc, PaperBlock, TaskStatus } from '../api/types'
import type {
  CardsView,
  EgressPlan,
  PaperBlockV2,
  RelevanceContent,
  Structure,
} from '../api/v02Types'
import { Icon } from '../components/Icon'
import { AnswerBubble } from '../deepread/AnswerBubble'
import { FocusPane, type FocusTabId } from '../deepread/FocusPane'
import { buildSymbolRegistry } from '../deepread/layout'
import { QaHistoryDrawer } from '../deepread/QaHistoryDrawer'
import { SelectionToolbarV2 } from '../deepread/SelectionToolbarV2'
import { extractTextModeSelection, type TextModeSelection } from '../deepread/textSelection'
import { TextModeView, type ReaderTypographyPrefs } from '../deepread/TextModeView'
import { useDeepReadCards } from '../deepread/useDeepReadCards'
import { useGuideConfig } from '../guide/context'
import { readiness } from '../guide/models'
import type { PdfPageIntent } from '../lib/pdfPageState'
import { perfCancel, perfEndAfterPaint, perfStart } from '../lib/perf'
import { buildSectionTree, formatSectionLabel } from '../lib/sectionTree'
import { EgressConsentDialog } from '../panorama/EgressConsentDialog'
import { useQaClient } from '../qa/context'
import type { AskAction, AskSelection, AskThread } from '../qa/types'
import { resolveQaModel, useQa } from '../qa/useQa'
import { jumpToSection } from '../reader/jump'
import { PdfViewer, type OutlineItem, type PdfViewerHandle, type ViewerReadingPosition } from '../reader/PdfViewer'

const READER_PREFS_KEY = 'peruse.v2.readerTypography'
const SPLIT_RATIO_KEY = 'peruse.v2.splitRatio'
const DEFAULT_TYPOGRAPHY: ReaderTypographyPrefs = { fontSize: 15.5, sheetWidth: 760, fontFamily: 'serif' }

function loadTypographyPrefs(): ReaderTypographyPrefs {
  try {
    const raw = localStorage.getItem(READER_PREFS_KEY)
    if (!raw) return DEFAULT_TYPOGRAPHY
    const p = JSON.parse(raw) as Partial<ReaderTypographyPrefs>
    return {
      fontSize: typeof p.fontSize === 'number' && p.fontSize >= 13 && p.fontSize <= 22 ? p.fontSize : 15.5,
      sheetWidth: typeof p.sheetWidth === 'number' && p.sheetWidth >= 600 && p.sheetWidth <= 1040 ? p.sheetWidth : 760,
      fontFamily: p.fontFamily === 'sans' ? 'sans' : 'serif',
    }
  } catch {
    return DEFAULT_TYPOGRAPHY
  }
}

function loadSplitRatio(): number {
  try {
    const raw = Number(localStorage.getItem(SPLIT_RATIO_KEY))
    return Number.isFinite(raw) && raw >= 35 && raw <= 75 ? raw : 57
  } catch {
    return 57
  }
}

function isAppendixSection(title: string, inAppendix: boolean): boolean {
  if (inAppendix) return true
  return /^(?:appendix\b|[A-Z]\.\d+\b|[A-Z]\s+[A-Z])/i.test(title.trim())
}

function isRunInSentenceHeading(sec: { number: string | null; title: string; level: number }): boolean {
  const t = sec.title.trim()
  return !sec.number && t.endsWith('.') && t.length <= 72
}

export interface PendingJumpTarget {
  key: number
  paperId: string
  blockId: string
  cellId?: string
}

export interface DeepReadPageProps {
  paperId: string
  paperTitle: string
  paperStatus?: TaskStatus
  /** 解析失败时重试解析（重新提交导入任务） */
  onRetryParse?: () => void
  doc: NormalizedPaperDoc | null
  structure: Structure | null
  cardsView: CardsView | null
  adaptivePlan?: AdaptiveWorkspacePlan | null
  adaptiveEnhancing?: boolean
  onEnhanceAdaptive?: () => void
  initialAdaptiveTab?: FocusTabId | null
  egressPlan?: EgressPlan | null
  loading?: boolean
  error?: ApiError | null
  viewerReady?: boolean
  initialBlockId?: string
  initialAnchorOffset?: number
  /** 直接使用 DeepReadPage 的调用方（无 App 受控意图）回退用的初始页 */
  initialPdfPage?: number
  /**
   * 统一的 PDF 页码意图：App 以 open / block / manual / external 四种来源下发，
   * 应用一次后经 onPdfIntentConsumed 清除。传入 pdfNavigationControlled 时，
   * 组件不再自行从 initialPdfPage / initialBlockId 推断 PDF 页，避免两份状态打架。
   */
  pdfIntent?: PdfPageIntent | null
  pdfNavigationControlled?: boolean
  onPdfIntentConsumed?: (seq: number) => void
  /** 精读页当前 PDF 页变化（手动切回 PDF / 文本模式当前块），App 用于生成 manual 意图 */
  onPdfPageChange?: (paperId: string, page: number) => void
  pendingJump?: PendingJumpTarget | null
  restoreScroll?: { key: number; scrollY: number; pdfPage?: number } | null
  leftMode: 'text' | 'pdf'
  onLeftModeChange: (mode: 'text' | 'pdf') => void
  onRetryCard: () => void
  onRetryLoad?: () => void
  onBackToShelf?: () => void
  onOpenSettings?: () => void
  onNotify?: (msg: string) => void
  onBlockChange?: (blockId: string) => void
  onReadingPosition?: (pos: {
    blockId?: string | null
    page: number | null
    offset: number
    blockIndex?: number
    pdf?: { page: number; zoom: number } | null
    scrollY: number
  }) => void
  onRecordJump: (
    originLabel: string,
    originBlockId: string,
    originLeftMode: 'text' | 'pdf',
    originScrollY: number,
    originPdfPage?: number,
  ) => void
  /** 当前研究画像名称（无画像时为 null） */
  activeProfileName?: string | null
  /**
   * 当前画像是否有可用条目（App 的单一数据源派生）：false=空画像（等同无画像，「结合我的方向」置灰）；
   * null=画像刚变更、正在同步（暂时置灰，不沿用旧判断）；undefined=未知
   */
  activeProfileUsable?: boolean | null
  /** 当前画像 `id@revision`；变化时作废并重拉依赖画像的发送计划 */
  activeProfileKey?: string | null
  /** 问答记录抽屉打开态（受控于 App，便于 ⌘K 全局打开） */
  qaHistoryOpen?: boolean
  onQaHistoryOpenChange?: (open: boolean) => void
}

const FLASH_DURATION_MS = 1500

/**
 * 排版原文模式下，合并子图的次块和已并入图注的独立 caption 块不在 DOM 中单独渲染。
 * 跳转/高亮/恢复位置时统一映射到渲染出来的主图块（fig.block_ids[0]），避免静默失效。
 */
function resolveTextDomBlockId(blockId: string, structure: Structure | null): string {
  if (!blockId || !structure) return blockId
  for (const fig of structure.figures) {
    const primary = fig.block_ids[0] ?? fig.caption_block_id
    if (!primary || primary === blockId) continue
    if (fig.caption_block_id === blockId || fig.block_ids.includes(blockId)) {
      return primary
    }
  }
  return blockId
}

function isContainerScrollable(container: HTMLElement | null): container is HTMLElement {
  if (!container) return false
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 960px)').matches
  ) {
    return false
  }
  return container.scrollHeight > container.clientHeight + 1
}

function findBlockForPdfPosition(blocks: PaperBlock[], page: number, yRatio: number): { block: PaperBlock; index: number } | null {
  let firstOnPage: { block: PaperBlock; index: number } | null = null
  let bestMatch: { block: PaperBlock; index: number; dist: number } | null = null
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]
    if (b.page !== page) continue
    if (!firstOnPage) firstOnPage = { block: b, index: i }
    if (b.bbox) {
      const top = b.bbox[1]
      const bottom = b.bbox[3]
      if (yRatio >= top && yRatio <= bottom) {
        return { block: b, index: i }
      }
      const dist = Math.min(Math.abs(yRatio - top), Math.abs(yRatio - bottom))
      if (!bestMatch || dist < bestMatch.dist) {
        bestMatch = { block: b, index: i, dist }
      }
    }
  }
  return bestMatch ? { block: bestMatch.block, index: bestMatch.index } : firstOnPage
}

export function DeepReadPage({
  paperId,
  paperTitle,
  paperStatus,
  onRetryParse,
  doc,
  structure,
  cardsView: initialCardsView,
  adaptivePlan = null,
  adaptiveEnhancing = false,
  onEnhanceAdaptive,
  initialAdaptiveTab = null,
  egressPlan = null,
  loading = false,
  error = null,
  viewerReady = false,
  initialBlockId,
  initialAnchorOffset = 0,
  initialPdfPage,
  pdfIntent = null,
  pdfNavigationControlled = false,
  onPdfIntentConsumed,
  onPdfPageChange,
  pendingJump = null,
  restoreScroll = null,
  leftMode,
  onLeftModeChange,
  onRetryCard,
  onRetryLoad,
  onBackToShelf,
  onOpenSettings,
  onNotify,
  onBlockChange,
  onReadingPosition,
  onRecordJump,
  activeProfileName = null,
  activeProfileUsable,
  activeProfileKey,
  qaHistoryOpen: qaHistoryOpenProp,
  onQaHistoryOpenChange,
}: DeepReadPageProps) {
  const client = useApi()
  const qaClient = useQaClient()
  const guideConfig = useGuideConfig()
  const isMock = client.kind === 'mock'

  const liveCards = useDeepReadCards({
    client,
    paperId,
    initialCardsView,
    onNotify,
    onFallbackRetry: onRetryCard,
  })

  const qa = useQa(qaClient, guideConfig, paperId, Boolean(qaClient))

  const effectiveProfileName = useMemo(() => {
    if (activeProfileName) return activeProfileName
    const rel = liveCards.cardsView?.cards.relevance?.result?.content as RelevanceContent | undefined
    return rel?.basis === 'profile' ? rel.profile_name : null
  }, [activeProfileName, liveCards.cardsView])
  const profileEmpty = Boolean(effectiveProfileName) && activeProfileUsable === false
  const profileSyncing = activeProfileUsable === null
  const hasActiveProfile = Boolean(effectiveProfileName) && !profileEmpty && !profileSyncing
  const noProfileMessage = profileSyncing
    ? '正在同步研究画像…'
    : profileEmpty
      ? '研究画像还没有可用条目，「结合我的方向」暂不可用（请先在研究画像页添加条目）'
      : undefined

  const qaChoice = resolveQaModel(guideConfig)
  const qaReadiness = guideConfig?.providers && qaChoice ? readiness(guideConfig.providers, qaChoice) : 'unknown'
  const modelConfigured = qaReadiness !== 'no-secret' && qaReadiness !== 'disabled'

  const [qaHistoryLocalOpen, setQaHistoryLocalOpen] = useState(false)
  const qaHistoryOpen = qaHistoryOpenProp !== undefined ? qaHistoryOpenProp : qaHistoryLocalOpen
  const setQaHistoryOpen = useCallback(
    (open: boolean) => {
      if (onQaHistoryOpenChange) onQaHistoryOpenChange(open)
      else setQaHistoryLocalOpen(open)
    },
    [onQaHistoryOpenChange],
  )

  const [textSelection, setTextSelection] = useState<TextModeSelection | null>(null)
  const dismissedSelKeyRef = useRef<string | null>(null)

  const [bubble, setBubble] = useState<{
    selection: AskSelection
    action: AskAction
    threadId: string | null
    showFollowupInput: boolean
  } | null>(null)

  // 刷新后若检测到正在进行中的划词问答任务，自动恢复次级气泡展示流式内容
  const resumedTaskIdRef = useRef<string | null>(null)
  useEffect(() => {
    const running = qa.running
    if (!running || resumedTaskIdRef.current === running.taskId) return
    resumedTaskIdRef.current = running.taskId
    setBubble((cur) =>
      cur
        ? cur
        : {
            selection: running.selection,
            action: running.action,
            threadId: running.threadId,
            showFollowupInput: false,
          },
    )
  }, [qa.running])

  const [selectionEgressPlan, setSelectionEgressPlan] = useState<EgressPlan | null>(null)
  const [egressPlanTick, setEgressPlanTick] = useState(0)
  const [qaConsentOpen, setQaConsentOpen] = useState(false)
  const [qaConsentPlan, setQaConsentPlan] = useState<EgressPlan | null>(null)
  const [qaConsentError, setQaConsentError] = useState<string | null>(null)
  const [qaConsentBusy, setQaConsentBusy] = useState(false)
  const pendingAskRef = useRef<{
    action: AskAction
    selection: AskSelection
    question?: string
    threadId?: string
  } | null>(null)

  // 仅渲染 role=body 的可读块（figure_label、page_furniture 严格过滤）
  const blocks = useMemo(() => {
    const raw = doc?.blocks ?? []
    return raw.filter((b) => {
      const role = (b as PaperBlockV2).role
      return !role || role === 'body'
    })
  }, [doc])

  const blocksById = useMemo(() => {
    const map = new Map<string, PaperBlock>()
    for (const b of blocks) map.set(b.block_id, b)
    return map
  }, [blocks])

  const sectionIndex = useMemo(() => buildSectionTree(doc?.blocks ?? []), [doc])
  const sections = useMemo(() => structure?.sections ?? [], [structure])

  // 结构解析中判断：自动退到 PDF 原版并提示「排版原文解析中」
  const isStructureParsing = Boolean(
    (!doc || !structure) &&
      (error?.code === 'DOC_NOT_READY' ||
        error?.code === 'STRUCTURE_NOT_READY' ||
        paperStatus === 'queued' ||
        paperStatus === 'running'),
  )
  // 解析失败（§6.2）：排版原文不可用，PDF 原版仍可读；用户可重试解析
  const isParseFailed = Boolean((!doc || !structure) && paperStatus === 'failed' && !isStructureParsing)
  const effectiveLeftMode: 'text' | 'pdf' = isStructureParsing || isParseFailed ? 'pdf' : leftMode

  const symbolRegistry = useMemo(
    () => buildSymbolRegistry(liveCards.symbolsContent, structure),
    [liveCards.symbolsContent, structure],
  )

  const pageImages = useMemo(
    () => (isMock && client.getMockPageImages ? client.getMockPageImages(paperId) : []),
    [isMock, client, paperId],
  )

  const firstBlockId = blocks[0]?.block_id ?? ''
  const [prevInitBlock, setPrevInitBlock] = useState<string | undefined>(initialBlockId)
  const [activeBlockId, setActiveBlockId] = useState<string>(initialBlockId || firstBlockId)
  const initialSecFromBlock = useMemo(() => {
    const bid = initialBlockId || firstBlockId
    const blk = bid ? blocksById.get(bid) : undefined
    return blk?.section_path[blk.section_path.length - 1] ?? blk?.section_path[0] ?? ''
  }, [initialBlockId, firstBlockId, blocksById])
  const [activeSectionId, setActiveSectionId] = useState<string>(initialSecFromBlock)
  const [mobilePane, setMobilePane] = useState<'source' | 'focus'>('source')
  const [selectedModuleId, setSelectedModuleId] = useState<string | null>(null)
  const [activeSymbol, setActiveSymbol] = useState<{ key: string; source: 'text' | 'module' | 'table' } | null>(null)
  const [flashingBlockId, setFlashingBlockId] = useState<string | null>(null)
  const [highlightedCellId, setHighlightedCellId] = useState<string | null>(null)
  const [highlightToken, setHighlightToken] = useState<number>(0)

  // v2.0 阅读体验控制：固定目录抽屉、文内全文搜索、排版偏好、可拖拽分栏、专注模式
  const [tocOpen, setTocOpen] = useState(false)
  const [tocQuery, setTocQuery] = useState('')
  const [tocAppendixOpen, setTocAppendixOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIdx, setSearchIdx] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [typoOpen, setTypoOpen] = useState(false)
  const [typography, setTypography] = useState<ReaderTypographyPrefs>(loadTypographyPrefs)
  const [splitRatio, setSplitRatio] = useState<number>(loadSplitRatio)
  const [focusCollapsed, setFocusCollapsed] = useState(false)
  const [draggingSplit, setDraggingSplit] = useState(false)
  const shellRef = useRef<HTMLElement>(null)

  const updateTypography = useCallback((patch: Partial<ReaderTypographyPrefs>) => {
    setTypography((prev) => {
      const next = { ...prev, ...patch }
      try {
        localStorage.setItem(READER_PREFS_KEY, JSON.stringify(next))
      } catch {}
      return next
    })
  }, [])

  // 初始打开（或异步 doc 到达后）按 activeBlockId 自动校准 activeSectionId
  useEffect(() => {
    const blk = blocksById.get(activeBlockId || firstBlockId)
    const secId = blk?.section_path[blk.section_path.length - 1] ?? blk?.section_path[0]
    if (secId && !activeSectionId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setActiveSectionId(secId)
    }
  }, [activeBlockId, firstBlockId, blocksById, activeSectionId])

  if (initialBlockId !== prevInitBlock) {
    setPrevInitBlock(initialBlockId)
    if (initialBlockId) {
      setActiveBlockId(initialBlockId)
      const blk = blocksById.get(initialBlockId)
      const secId = blk?.section_path[blk.section_path.length - 1] ?? blk?.section_path[0]
      if (secId) setActiveSectionId(secId)
    }
  }

  const effectiveBlockId = activeBlockId || firstBlockId
  const effectiveSectionId =
    activeSectionId ||
    blocksById.get(effectiveBlockId)?.section_path[
      (blocksById.get(effectiveBlockId)?.section_path.length ?? 1) - 1
    ] ||
    sections[0]?.section_id ||
    ''

  const pdfScrollRef = useRef<HTMLDivElement>(null)
  const pdfViewerRef = useRef<PdfViewerHandle>(null)
  const currentPdfPageRef = useRef<number>(initialPdfPage ?? 1)
  /** 已应用过的 PDF 页码目标 key（意图 seq / block id / 初始页），只防同一目标重复应用 */
  const lastAppliedPdfTargetRef = useRef<string | null>(null)
  /** 直接调用方的 initialPdfPage 只恢复一次，避免 props 晚到或重渲染时反复回滚用户滚动 */
  const initialPdfFallbackConsumedRef = useRef(false)
  const skipNextBlockScrollRef = useRef<number | null>(null)
  const programmaticScrollUntilRef = useRef<number>(0)
  const pdfReportTimerRef = useRef<number | null>(null)
  const flashTimerRef = useRef<number | null>(null)
  const scrollCleanupRef = useRef<(() => void) | null>(null)
  /** 最近一次应用内跳转的目标：上报 ?b= 后 initialBlockId 会等于它，此时不能再执行「初始定位」把跳转的闪烁计时取消 */
  const lastJumpTargetRef = useRef<{ paperId: string; blockId: string } | null>(null)
  const handledJumpKeyRef = useRef<number | null>(null)
  /** PDF 原版跳转后固定目标块，直到用户主动滚动：避免位置同步按页内几何把 ?b= 改成同页的另一块（M6 复审 S-4） */
  const pdfJumpPinRef = useRef<{ page: number; blockId: string } | null>(null)

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current)
      if (pdfReportTimerRef.current) window.clearTimeout(pdfReportTimerRef.current)
      scrollCleanupRef.current?.()
    }
  }, [])

  const triggerFlash = useCallback((blockId: string | null, cellId: string | null) => {
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current)
    setFlashingBlockId(cellId ? null : blockId)
    setHighlightedCellId(cellId)
    setHighlightToken((t) => t + 1)
    flashTimerRef.current = window.setTimeout(() => {
      setFlashingBlockId(null)
      setHighlightedCellId(null)
    }, FLASH_DURATION_MS)
  }, [])

  const scrollDomToBlock = useCallback(
    (blockId: string, instant = false, offset = 0, alignTop = false, onVisible?: () => void) => {
      if (!blockId) return
      scrollCleanupRef.current?.()
      scrollCleanupRef.current = null
      programmaticScrollUntilRef.current = Date.now() + 900

      let cancelled = false
      let retryTimer: number | null = null
      let settleTimer: number | null = null
      let settleListener: { target: EventTarget; fn: () => void } | null = null

      const finishVisible = () => {
        if (cancelled) return
        if (settleTimer !== null) {
          window.clearTimeout(settleTimer)
          settleTimer = null
        }
        if (settleListener) {
          settleListener.target.removeEventListener('scrollend', settleListener.fn)
          settleListener = null
        }
        onVisible?.()
      }

      const run = () => {
        if (cancelled) return true
        const container = pdfScrollRef.current
        const domId = resolveTextDomBlockId(blockId, structure)
        const el = document.getElementById(`paper-block-${domId}`)
        if (!el) return false
        const elRect = el.getBoundingClientRect()
        const offsetPx = offset > 0 ? Math.min(1, offset) * elRect.height : 0

        if (isContainerScrollable(container)) {
          const containerRect = container.getBoundingClientRect()
          const margin = alignTop || offset > 0 ? 0 : container.clientHeight * 0.25
          const targetTop = Math.max(0, container.scrollTop + (elRect.top - containerRect.top) + offsetPx - margin)
          const distance = Math.abs(targetTop - container.scrollTop)
          // 远距离（> 0.85 屏）瞬时定位，保证 300 ms 内可见；仅近距离使用平滑滚动
          const useSmooth = !instant && distance > 4 && distance <= container.clientHeight * 0.85
          if (typeof container.scrollTo === 'function') {
            container.scrollTo({ top: targetTop, behavior: useSmooth ? 'smooth' : 'auto' })
          } else {
            container.scrollTop = targetTop
          }
          if (!useSmooth) {
            finishVisible()
          } else {
            const onEnd = () => finishVisible()
            settleListener = { target: container, fn: onEnd }
            container.addEventListener('scrollend', onEnd, { once: true })
            settleTimer = window.setTimeout(onEnd, 180)
          }
          return true
        }

        const winH = typeof window !== 'undefined' ? window.innerHeight : 800
        const curY = typeof window !== 'undefined' ? window.scrollY : 0
        const margin = alignTop || offset > 0 ? 0 : winH * 0.25
        const targetWinTop = Math.max(0, curY + elRect.top + offsetPx - margin)
        const distance = Math.abs(targetWinTop - curY)
        const useSmooth = !instant && distance > 4 && distance <= winH * 0.85
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          window.scrollTo({ top: targetWinTop, behavior: useSmooth ? 'smooth' : 'auto' })
        }
        if (!useSmooth || typeof window === 'undefined') {
          finishVisible()
        } else {
          const onEnd = () => finishVisible()
          settleListener = { target: window, fn: onEnd }
          window.addEventListener('scrollend', onEnd, { once: true })
          settleTimer = window.setTimeout(onEnd, 180)
        }
        return true
      }

      const raf = window.requestAnimationFrame(() => {
        if (!run() && !cancelled) {
          retryTimer = window.setTimeout(() => {
            if (!run() && !cancelled) finishVisible()
          }, 32)
        }
      })

      const cleanup = () => {
        cancelled = true
        window.cancelAnimationFrame(raf)
        if (retryTimer !== null) window.clearTimeout(retryTimer)
        if (settleTimer !== null) window.clearTimeout(settleTimer)
        if (settleListener) {
          settleListener.target.removeEventListener('scrollend', settleListener.fn)
          settleListener = null
        }
      }
      scrollCleanupRef.current = cleanup
      return cleanup
    },
    [structure],
  )

  /**
   * 统一出处跳转（规格 §4.2）：
   * - 支持 blockId / cellId / sectionId
   * - 锚点失效时只提示「待核对」，不跳转
   * - 记录返回栈（recordBack=true）
   * - 排版原文模式：滚到目标块并 1.5s 柔和闪烁；单元格目标只高亮该单元格
   * - PDF 原版模式：bbox 高亮 1.5s → 无 bbox 用页码 → 无页码按 F1 章节回退并提示「无坐标」
   * - 两种模式下均更新 ?b= 与阅读位置
   */
  const executeJump = useCallback(
    (opts: {
      blockId?: string | null
      cellId?: string | null
      sectionId?: string | null
      originLabel?: string
      recordBack?: boolean
    }) => {
      perfStart('jump', { detail: { mode: effectiveLeftMode, cell: Boolean(opts.cellId), cache: effectiveLeftMode === 'pdf' ? 'cold' : 'warm' } })

      // 1. 解析单元格与块目标
      let targetCellId = opts.cellId ?? null
      let targetBlockId = opts.blockId ?? null
      let targetPage: number | null = null
      let targetBbox: BBox | null = null

      if (targetCellId && structure) {
        for (const tab of structure.tables) {
          const cell = tab.grid?.cells.find((c) => c.cell_id === targetCellId)
          if (cell) {
            targetBlockId = targetBlockId || tab.block_id
            targetPage = tab.page ?? null
            targetBbox = cell.bbox ?? tab.bbox ?? null
            break
          }
        }
      }

      const targetBlock = targetBlockId ? blocksById.get(targetBlockId) ?? null : null
      if (targetBlock) {
        targetPage = targetPage ?? targetBlock.page
        targetBbox = targetBbox ?? targetBlock.bbox
      } else if (!opts.sectionId) {
        perfCancel('jump')
        onNotify?.('该出处锚点已失效（待核对），无法跳转')
        return
      } else {
        targetCellId = null
      }

      // 2. 记录返回栈
      if (opts.recordBack && targetBlockId) {
        const prevBlock = blocksById.get(effectiveBlockId)
        const prevSec = sections.find((s) => s.section_id === effectiveSectionId)
        const fallbackLabel = `${prevSec?.number ? `§${prevSec.number}` : '精读'}${prevBlock?.page ? ` (p.${prevBlock.page})` : ''}`
        const container = pdfScrollRef.current
        const currentScrollY = isContainerScrollable(container)
          ? container.scrollTop
          : typeof window !== 'undefined'
            ? window.scrollY
            : 0
        onRecordJump(
          opts.originLabel || fallbackLabel,
          effectiveBlockId,
          // 记录用户记住的偏好；解析中被强制成 PDF 时，回到刚才不能把偏好改成 PDF（M6 复审 S-3）
          leftMode,
          currentScrollY,
          currentPdfPageRef.current,
        )
      }

      // 3. 更新活动块、章节与 ?b=
      if (targetBlockId) {
        lastJumpTargetRef.current = { paperId, blockId: targetBlockId }
        setActiveBlockId(targetBlockId)
        onBlockChange?.(targetBlockId)
        const idx = blocks.findIndex((b) => b.block_id === targetBlockId)
        if (idx >= 0) {
          onReadingPosition?.({
            blockId: targetBlockId,
            page: targetPage ?? blocks[idx].page,
            offset: 0,
            blockIndex: idx + 1,
            pdf: effectiveLeftMode === 'pdf' && targetPage ? { page: targetPage, zoom: 1 } : undefined,
            scrollY: 0,
          })
        }
      }

      const nextSecId =
        opts.sectionId ??
        targetBlock?.section_path[targetBlock.section_path.length - 1] ??
        targetBlock?.section_path[0]
      if (nextSecId) setActiveSectionId(nextSecId)
      setMobilePane('source')

      // 4. 按当前左栏模式执行定位与高亮
      if (effectiveLeftMode === 'pdf') {
        programmaticScrollUntilRef.current = Date.now() + 900
        pdfJumpPinRef.current = targetBlockId && targetPage !== null ? { page: targetPage, blockId: targetBlockId } : null
        if (targetPage !== null && targetBbox) {
          currentPdfPageRef.current = targetPage
          onPdfPageChange?.(paperId, targetPage)
          if (pdfViewerRef.current?.highlightBbox) {
            pdfViewerRef.current.highlightBbox(targetPage, targetBbox)
          } else {
            pdfViewerRef.current?.scrollToPage(targetPage, targetBbox[1])
          }
          const pageCard = document.querySelector<HTMLElement>(`[data-pdf-page="${targetPage}"]`)
          if (pageCard && typeof pageCard.scrollIntoView === 'function') {
            pageCard.scrollIntoView({ block: 'start', behavior: 'auto' })
          }
        } else if (targetPage !== null) {
          currentPdfPageRef.current = targetPage
          onPdfPageChange?.(paperId, targetPage)
          pdfViewerRef.current?.scrollToPage(targetPage)
          const pageCard = document.querySelector<HTMLElement>(`[data-pdf-page="${targetPage}"]`)
          if (pageCard && typeof pageCard.scrollIntoView === 'function') {
            pageCard.scrollIntoView({ block: 'start', behavior: 'auto' })
          }
          onNotify?.(`已定位到第 ${targetPage} 页`)
        } else {
          // 按 F1 章节回退规则并提示「无坐标」
          const fallbackSecId = opts.sectionId ?? targetBlock?.section_path[targetBlock.section_path.length - 1]
          if (fallbackSecId && doc) {
            const notice = jumpToSection(fallbackSecId, doc.blocks, sectionIndex, pdfViewerRef.current)
            if (notice?.kind === 'ancestor') {
              onNotify?.(`无坐标，已回退到上级章节「${notice.viaTitle}」`)
            } else {
              onNotify?.('无坐标')
            }
          } else {
            onNotify?.('无坐标')
          }
        }
      } else if (targetBlockId) {
        // 先定位到目标进入视口，再开始 1.5s 柔和闪烁计时（规格 §4.2 / §6.1）
        const domBlockId = resolveTextDomBlockId(targetBlockId, structure)
        scrollDomToBlock(domBlockId, false, 0, false, () => {
          triggerFlash(domBlockId, targetCellId)
          perfEndAfterPaint('jump')
        })
      }

      // PDF 原版：高亮/滚动指令已发出，下一次绘制即可见；排版原文：在 onVisible 回调里结束
      if (effectiveLeftMode === 'pdf' || !targetBlockId) perfEndAfterPaint('jump')
    },
    [
      structure,
      blocksById,
      blocks,
      effectiveBlockId,
      effectiveSectionId,
      effectiveLeftMode,
      sections,
      doc,
      sectionIndex,
      leftMode,
      onRecordJump,
      onBlockChange,
      onReadingPosition,
      onNotify,
      triggerFlash,
      scrollDomToBlock,
      paperId,
      onPdfPageChange,
    ],
  )

  // 处理来自全景页的带单元格/块跳转（含 1.5s 高亮闪烁）；StrictMode 下仅在实际触发后标记已处理
  useEffect(() => {
    if (!pendingJump || pendingJump.key === handledJumpKeyRef.current) return
    if (!doc && effectiveLeftMode === 'text') return
    let cancelled = false
    const raf = window.requestAnimationFrame(() => {
      if (cancelled || pendingJump.key === handledJumpKeyRef.current) return
      handledJumpKeyRef.current = pendingJump.key
      executeJump({
        blockId: pendingJump.blockId,
        cellId: pendingJump.cellId,
        recordBack: false,
      })
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(raf)
    }
  }, [pendingJump, doc, effectiveLeftMode, executeJump])

  // 处理 JumpBackToast 恢复滚动位置（含 PDF 页恢复）
  useEffect(() => {
    if (!restoreScroll) return
    skipNextBlockScrollRef.current = restoreScroll.key
    programmaticScrollUntilRef.current = Date.now() + 900
    const run = () => {
      if (effectiveLeftMode === 'pdf' && restoreScroll.pdfPage) {
        currentPdfPageRef.current = restoreScroll.pdfPage
        onPdfPageChange?.(paperId, restoreScroll.pdfPage)
        pdfViewerRef.current?.scrollToPage(restoreScroll.pdfPage)
        const pageCard = document.querySelector<HTMLElement>(`[data-pdf-page="${restoreScroll.pdfPage}"]`)
        if (pageCard && typeof pageCard.scrollIntoView === 'function') {
          pageCard.scrollIntoView({ block: 'start', behavior: 'auto' })
        }
        return
      }
      const container = pdfScrollRef.current
      if (isContainerScrollable(container)) {
        if (typeof container.scrollTo === 'function') {
          container.scrollTo({ top: restoreScroll.scrollY, behavior: 'auto' })
        } else {
          container.scrollTop = restoreScroll.scrollY
        }
      } else if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: restoreScroll.scrollY, behavior: 'auto' })
      }
    }
    const raf = window.requestAnimationFrame(() => {
      run()
      window.setTimeout(run, 40)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [restoreScroll, effectiveLeftMode, onPdfPageChange, paperId])

  // 统一的 PDF 页码定位：App 下发的一次性 intent（open / block / manual / external）优先；
  // 直接使用本组件的调用方（无受控意图）回退到 initialBlockId / initialPdfPage。
  // 同一个 intent.seq / block / 初始页只应用一次，消费后由 App 清空，不再按页码长期记忆。
  useEffect(() => {
    if (skipNextBlockScrollRef.current !== null && restoreScroll?.key === skipNextBlockScrollRef.current) {
      skipNextBlockScrollRef.current = null
      return
    }
    if (pendingJump && pendingJump.key !== handledJumpKeyRef.current) return

    if (effectiveLeftMode === 'pdf') {
      // PDF 容器/查看器还没挂载时不要消费意图，等 surface 就绪后这个 effect 会重跑
      if (!(pageImages.length > 0 || viewerReady || doc)) return

      const intent = pdfIntent && pdfIntent.paperId === paperId ? pdfIntent : null
      let target: { page: number; key: string; intent: PdfPageIntent | null } | null = null
      if (intent && intent.page > 0) {
        target = { page: intent.page, key: `intent:${intent.seq}`, intent }
      } else if (!pdfNavigationControlled) {
        const blockPage = initialBlockId ? blocksById.get(initialBlockId)?.page : null
        if (blockPage && blockPage > 0) {
          target = { page: blockPage, key: `block:${initialBlockId}:${blockPage}`, intent: null }
        } else if (!initialPdfFallbackConsumedRef.current && initialPdfPage && initialPdfPage > 0) {
          target = { page: initialPdfPage, key: `open:${initialPdfPage}`, intent: null }
        }
      }

      if (!target) {
        if (!intent) perfCancel('resume')
        return
      }
      if (lastAppliedPdfTargetRef.current === target.key) return
      lastAppliedPdfTargetRef.current = target.key
      if (target.key.startsWith('open:')) initialPdfFallbackConsumedRef.current = true

      currentPdfPageRef.current = target.page
      programmaticScrollUntilRef.current = Date.now() + 900
      let applied = false
      const raf = window.requestAnimationFrame(() => {
        applied = true
        // 页码意图落地时取消旧页（如文档就绪先 publish 的 page=1）尚未触发的上报
        if (pdfReportTimerRef.current !== null) {
          window.clearTimeout(pdfReportTimerRef.current)
          pdfReportTimerRef.current = null
        }
        pdfViewerRef.current?.scrollToPage(target.page)
        const pageCard = document.querySelector<HTMLElement>(`[data-pdf-page="${target.page}"]`)
        if (pageCard && typeof pageCard.scrollIntoView === 'function') {
          pageCard.scrollIntoView({ block: 'start', behavior: 'auto' })
        }
        onPdfPageChange?.(paperId, target.page)
        if (target.intent) onPdfIntentConsumed?.(target.intent.seq)
        perfEndAfterPaint('resume', { cache: 'warm' })
      })
      return () => {
        window.cancelAnimationFrame(raf)
        // StrictMode / 依赖变化导致 rAF 未执行时回滚，保证真正定位发生前不会被误记为已应用
        if (!applied && lastAppliedPdfTargetRef.current === target.key) {
          lastAppliedPdfTargetRef.current = null
        }
      }
    }

    if (blocks.length === 0) return
    if (!initialBlockId) {
      perfCancel('resume')
      return
    }
    const jumped = lastJumpTargetRef.current
    if (jumped && jumped.paperId === paperId && jumped.blockId === initialBlockId) return
    lastJumpTargetRef.current = null
    return scrollDomToBlock(initialBlockId, true, initialAnchorOffset, true, () => perfEndAfterPaint('resume', { cache: 'warm' }))
  }, [
    paperId,
    effectiveLeftMode,
    initialBlockId,
    initialAnchorOffset,
    initialPdfPage,
    pdfIntent,
    pdfNavigationControlled,
    onPdfIntentConsumed,
    onPdfPageChange,
    blocks.length,
    blocksById,
    scrollDomToBlock,
    restoreScroll?.key,
    pendingJump,
    pageImages.length,
    viewerReady,
    doc,
  ])

  // 排版原文模式：当前块所在页就是切回 PDF 时的“当前页”，手动切换由 App 生成 manual 意图。
  useEffect(() => {
    if (effectiveLeftMode !== 'text') return
    const block = blocksById.get(effectiveBlockId)
    if (!block?.page) return
    currentPdfPageRef.current = block.page
    onPdfPageChange?.(paperId, block.page)
  }, [effectiveLeftMode, effectiveBlockId, blocksById, paperId, onPdfPageChange])

  // 用户自己滚动（滚轮、触摸、键盘、点按）后解除 PDF 跳转固定
  useEffect(() => {
    const release = () => {
      if (Date.now() < programmaticScrollUntilRef.current) return
      pdfJumpPinRef.current = null
    }
    const events = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const
    for (const ev of events) document.addEventListener(ev, release, { capture: true, passive: true })
    return () => {
      for (const ev of events) document.removeEventListener(ev, release, { capture: true })
    }
  }, [])

  // 视觉滚动联动 200ms 快速同步右栏，阅读位置持久化仍保持 800ms 防抖
  useEffect(() => {
    const container = pdfScrollRef.current
    if (effectiveLeftMode === 'text' && blocks.length === 0) return
    if (effectiveLeftMode === 'pdf' && pageImages.length === 0) return
    let visualTimer: number | null = null
    let saveTimer: number | null = null

    const findCurrentVisible = () => {
      if (Date.now() < programmaticScrollUntilRef.current) return null
      const scrollable = isContainerScrollable(container)
      const topEdge = scrollable ? container.getBoundingClientRect().top + 16 : 64
      const scrollY = scrollable ? container.scrollTop : typeof window !== 'undefined' ? window.scrollY : 0

      if (effectiveLeftMode === 'pdf') {
        const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-pdf-page]'))
        for (const card of cards) {
          const rect = card.getBoundingClientRect()
          if (rect.bottom >= topEdge) {
            const page = Number.parseInt(card.dataset.pdfPage ?? '1', 10) || 1
            const offset = rect.height > 0 ? Math.max(0, Math.min(1, (topEdge - rect.top) / rect.height)) : 0
            const matched = findBlockForPdfPosition(blocks, page, offset)
            return { kind: 'pdf' as const, page, offset, scrollY, matched }
          }
        }
        return null
      }

      for (let i = 0; i < blocks.length; i += 1) {
        const blk = blocks[i]
        const el = document.getElementById(`paper-block-${blk.block_id}`)
        if (!el) continue
        const rect = el.getBoundingClientRect()
        if (rect.bottom >= topEdge) {
          const offset = rect.height > 0 ? Math.max(0, Math.min(1, (topEdge - rect.top) / rect.height)) : 0
          return { kind: 'text' as const, blockId: blk.block_id, page: blk.page, offset, index: i + 1, scrollY, blk }
        }
      }
      return null
    }

    const syncVisual = () => {
      const hit = findCurrentVisible()
      if (!hit) return
      if (hit.kind === 'pdf') {
        currentPdfPageRef.current = hit.page
        onPdfPageChange?.(paperId, hit.page)
        if (hit.matched) {
          setActiveBlockId(hit.matched.block.block_id)
          const secId =
            hit.matched.block.section_path[hit.matched.block.section_path.length - 1] ??
            hit.matched.block.section_path[0]
          if (secId) setActiveSectionId(secId)
        }
      } else {
        setActiveBlockId(hit.blockId)
        const secId = hit.blk.section_path[hit.blk.section_path.length - 1] ?? hit.blk.section_path[0]
        if (secId) setActiveSectionId(secId)
      }
    }

    const syncPersist = () => {
      const hit = findCurrentVisible()
      if (!hit) return
      if (hit.kind === 'pdf') {
        if (hit.matched) onBlockChange?.(hit.matched.block.block_id)
        onReadingPosition?.({
          blockId: hit.matched?.block.block_id,
          page: hit.page,
          offset: hit.offset,
          blockIndex: hit.matched ? hit.matched.index + 1 : undefined,
          pdf: { page: hit.page, zoom: 1 },
          scrollY: hit.scrollY,
        })
      } else {
        onBlockChange?.(hit.blockId)
        onReadingPosition?.({
          blockId: hit.blockId,
          page: hit.page,
          offset: hit.offset,
          blockIndex: hit.index,
          scrollY: hit.scrollY,
        })
      }
    }

    const onScroll = () => {
      if (visualTimer) window.clearTimeout(visualTimer)
      if (saveTimer) window.clearTimeout(saveTimer)
      visualTimer = window.setTimeout(syncVisual, 200)
      saveTimer = window.setTimeout(syncPersist, 800)
    }

    container?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (visualTimer) window.clearTimeout(visualTimer)
      if (saveTimer) window.clearTimeout(saveTimer)
      container?.removeEventListener('scroll', onScroll)
      window.removeEventListener('scroll', onScroll)
    }
  }, [effectiveLeftMode, blocks, pageImages.length, onBlockChange, onPdfPageChange, onReadingPosition, paperId])

  // 真实 PdfViewer 滚动停止 800ms 后同步 ?b=、右侧相关卡片与后端 reading-state（修复 PDF 模式不更新 ?b=）
  const handlePdfViewerPos = useCallback(
    (pos: ViewerReadingPosition) => {
      currentPdfPageRef.current = pos.page
      onPdfPageChange?.(paperId, pos.page)
      // 程序化恢复窗口内到达的页（例如文档就绪先 publish 的 page=1）会清掉旧页的
      // 800ms 上报定时器，避免目标页落地后旧页仍被补写回阅读位置。
      if (!pos.following || Date.now() < programmaticScrollUntilRef.current) {
        if (pdfReportTimerRef.current !== null) {
          window.clearTimeout(pdfReportTimerRef.current)
          pdfReportTimerRef.current = null
        }
        return
      }
      if (pdfReportTimerRef.current !== null) window.clearTimeout(pdfReportTimerRef.current)
      pdfReportTimerRef.current = window.setTimeout(() => {
        const pin = pdfJumpPinRef.current
        if (pin && pin.page !== pos.page) pdfJumpPinRef.current = null
        const pinned = pdfJumpPinRef.current
        const matched = pinned
          ? (() => {
              const idx = blocks.findIndex((b) => b.block_id === pinned.blockId)
              return idx >= 0 ? { block: blocks[idx], index: idx } : null
            })()
          : findBlockForPdfPosition(blocks, pos.page, pos.y)
        if (matched) {
          setActiveBlockId(matched.block.block_id)
          const secId =
            matched.block.section_path[matched.block.section_path.length - 1] ?? matched.block.section_path[0]
          if (secId) setActiveSectionId(secId)
          onBlockChange?.(matched.block.block_id)
        }
        onReadingPosition?.({
          blockId: matched?.block.block_id,
          page: pos.page,
          offset: pos.y,
          blockIndex: matched ? matched.index + 1 : undefined,
          pdf: { page: pos.page, zoom: 1 },
          scrollY: 0,
        })
      }, 800)
    },
    [blocks, onBlockChange, onPdfPageChange, onReadingPosition, paperId],
  )

  // 排版原文划词提取（≥ 2 字符，跨块/跨公式取起止块之间的块，不做几何映射）
  const syncTextSelection = useCallback(() => {
    if (effectiveLeftMode !== 'text' || !qaClient) return
    const container = pdfScrollRef.current
    if (!container) return
    const next = extractTextModeSelection(container, blocks, 2)
    if (!next) {
      dismissedSelKeyRef.current = null
      setTextSelection(null)
      return
    }
    if (dismissedSelKeyRef.current === next.key) return
    dismissedSelKeyRef.current = null
    setTextSelection(next)
  }, [effectiveLeftMode, qaClient, blocks])

  const dismissTextSelection = useCallback(() => {
    const container = pdfScrollRef.current
    if (container) {
      const current = extractTextModeSelection(container, blocks, 2)
      dismissedSelKeyRef.current = current?.key ?? null
    }
    setTextSelection(null)
  }, [blocks])

  useEffect(() => {
    if (effectiveLeftMode !== 'text' || !qaClient) return
    const onSelectionChange = () => {
      const container = pdfScrollRef.current
      const current = container ? extractTextModeSelection(container, blocks, 2) : null
      if (!current) {
        dismissedSelKeyRef.current = null
        setTextSelection(null)
      } else if (dismissedSelKeyRef.current && dismissedSelKeyRef.current !== current.key) {
        dismissedSelKeyRef.current = null
      }
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-testid="selection-toolbar-v2"]')) return
      if (textSelection) setTextSelection(null)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [effectiveLeftMode, qaClient, blocks, textSelection])

  const prepareQaConsentPlan = useCallback(
    async (action?: AskAction) => {
      if (!client.getEgressPlan) return
      setQaConsentBusy(true)
      setQaConsentError(null)
      try {
        const plan = await client.getEgressPlan(paperId, 'selection_qa', undefined, action ? { action } : undefined)
        if (plan?.destination) {
          setQaConsentPlan(plan)
        } else {
          setQaConsentPlan(null)
          setQaConsentError('当前未返回可用的模型发送计划，请检查模型配置或重试。')
        }
      } catch (err) {
        if (!isAbortError(err)) {
          setQaConsentPlan(null)
          setQaConsentError(`无法获取发送计划（${toApiError(err).message}），请重试。`)
        }
      } finally {
        setQaConsentBusy(false)
      }
    },
    [client, paperId],
  )

  const submitAsk = useCallback(
    async (input: { action: AskAction; selection: AskSelection; question?: string; threadId?: string }) => {
      if (!qaClient) return
      const res = await qa.ask(input)
      if (res.accepted) {
        setBubble((prev) =>
          prev
            ? { ...prev, threadId: res.accepted!.thread_id, action: input.action, showFollowupInput: false }
            : {
                selection: input.selection,
                action: input.action,
                threadId: res.accepted!.thread_id,
                showFollowupInput: false,
              },
        )
        return
      }
      if (res.error?.code === 'EGRESS_NOT_ACKNOWLEDGED') {
        qa.dismissFailure()
        pendingAskRef.current = input
        setQaConsentOpen(true)
        await prepareQaConsentPlan(input.action)
      }
    },
    [qaClient, qa, prepareQaConsentPlan],
  )

  const confirmQaEgress = useCallback(async () => {
    const dest = qaConsentPlan?.destination
    if (!dest || !client.acknowledgeEgress) return
    const pending = pendingAskRef.current
    const includesProfile =
      Boolean(qaConsentPlan?.sends.some((s) => s.what === 'profile_summary')) ||
      pending?.action === 'my_direction'
    const scopes: ('paper' | 'profile')[] = includesProfile ? ['paper', 'profile'] : ['paper']
    setQaConsentBusy(true)
    setQaConsentError(null)
    try {
      await client.acknowledgeEgress({ provider: dest.provider, variant: dest.variant, scopes })
      for (const entry of qaConsentPlan?.also ?? []) {
        if (!entry.destination || !entry.destination.variant?.trim()) continue
        const entryScopes: ('paper' | 'profile')[] = entry.sends.some((s) => s.what === 'profile_summary')
          ? ['paper', 'profile']
          : ['paper']
        await client.acknowledgeEgress({
          provider: entry.destination.provider,
          variant: entry.destination.variant.trim(),
          scopes: entryScopes,
        })
      }
      setQaConsentOpen(false)
      setEgressPlanTick((t) => t + 1)
      if (pending) {
        pendingAskRef.current = null
        await submitAsk(pending)
      }
    } catch (err) {
      setQaConsentError(`确认发送失败：${toApiError(err).message}`)
    } finally {
      setQaConsentBusy(false)
    }
  }, [qaConsentPlan, client, submitAsk])

  const handleGuideToSettings = useCallback(() => {
    setTextSelection(null)
    onNotify?.('尚未配置可用模型，请先在设置抽屉中完成模型配置')
    onOpenSettings?.()
  }, [onNotify, onOpenSettings])

  const handleSelectionAction = useCallback(
    (action: AskAction, payload: AskSelection) => {
      dismissTextSelection()
      window.getSelection()?.removeAllRanges()
      if (qa.running) {
        onNotify?.('当前有正在生成的回答，请稍候完成后再发起新提问')
        return
      }
      setMobilePane('focus')
      if (action === 'followup') {
        qa.dismissFailure()
        setBubble({ selection: payload, action: 'followup', threadId: null, showFollowupInput: true })
        return
      }
      setBubble({ selection: payload, action, threadId: null, showFollowupInput: false })
      void submitAsk({ action, selection: payload })
    },
    [dismissTextSelection, qa, onNotify, submitAsk],
  )

  const handleContinueThread = useCallback((thread: AskThread) => {
    const firstUser = thread.messages.find((m) => m.role === 'user')
    const sel: AskSelection = firstUser?.selection
      ? {
          source: firstUser.selection.source,
          page: firstUser.selection.page,
          text: firstUser.selection.text,
          rects: firstUser.selection.rects,
          // 仅排版原文线程带 block_ids；PDF（或缺省 source 的旧线程）必须省略，否则后端 422
          ...(firstUser.selection.source === 'text'
            ? { block_ids: firstUser.selection.block_ids ?? firstUser.selection.mapped_block_ids }
            : {}),
        }
      : { source: 'text', page: null, text: thread.title, rects: [] }
    const lastAction = thread.messages[thread.messages.length - 1]?.action ?? 'followup'
    setMobilePane('focus')
    // 上一次提问的失败只属于它自己的线程，不带进新打开的线程（M7 复审 S-5）
    qa.dismissFailure()
    setBubble({ selection: sel, action: lastAction, threadId: thread.id, showFollowupInput: true })
  }, [qa])

  const activeBubbleThread = useMemo(() => {
    const tid = bubble?.threadId ?? qa.running?.threadId ?? null
    if (!tid) return null
    return qa.threads.find((t) => t.id === tid) ?? null
  }, [bubble?.threadId, qa.running?.threadId, qa.threads])

  // 气泡「发往何处」的发送计划必须与本次请求的动作一致（api-v02 §9：my_direction 含 profile_summary，其余不含）。
  // 动作口径与 AnswerBubble 一致：进行中的请求 > 线程最近一条回答 > 气泡发起动作。
  const bubbleAction: AskAction | null = bubble
    ? (qa.running?.action ??
      [...(activeBubbleThread?.messages ?? [])].reverse().find((m) => m.role === 'assistant')?.action ??
      bubble.action)
    : null
  useEffect(() => {
    // 动作或画像变了：先作废旧计划（可能含另一动作/旧画像的 profile_summary），再拉新计划
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectionEgressPlan(null)
    // 画像正在同步（切换 / 保存 / 删除进行中）：旧计划已作废，等新画像就绪后再按新状态拉取（E-1）
    if (activeProfileUsable === null) return
    if (!client.getEgressPlan || !bubbleAction) return
    const ctrl = new AbortController()
    void client
      .getEgressPlan(paperId, 'selection_qa', undefined, { action: bubbleAction, signal: ctrl.signal })
      .then((plan) => {
        if (!ctrl.signal.aborted) setSelectionEgressPlan(plan)
      })
      .catch(() => {
        // 取不到该动作的计划时宁可不显示，也不展示另一动作的（缺 profile_summary 的）计划
        if (!ctrl.signal.aborted) setSelectionEgressPlan(null)
      })
    return () => ctrl.abort()
  }, [client, paperId, bubbleAction, egressPlanTick, activeProfileKey, activeProfileUsable])

  // 文内全文检索（穿透虚拟化，直接检索内存中全部 blocks）
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q || effectiveLeftMode !== 'text') return []
    const hits: PaperBlock[] = []
    for (const b of blocks) {
      if (b.markdown_latex && b.markdown_latex.toLowerCase().includes(q)) {
        hits.push(b)
      }
    }
    return hits
  }, [searchQuery, blocks, effectiveLeftMode])

  const safeSearchIdx = searchMatches.length > 0 ? ((searchIdx % searchMatches.length) + searchMatches.length) % searchMatches.length : 0
  const activeSearchBlock = searchMatches[safeSearchIdx] ?? null

  const jumpToSearchHit = useCallback(
    (nextIndex: number) => {
      if (searchMatches.length === 0) return
      const normalized = ((nextIndex % searchMatches.length) + searchMatches.length) % searchMatches.length
      setSearchIdx(normalized)
      const hit = searchMatches[normalized]
      if (hit) {
        executeJump({ blockId: hit.block_id, originLabel: `文内搜索「${searchQuery.trim()}」`, recordBack: false })
      }
    },
    [searchMatches, searchQuery, executeJump],
  )

  // 分栏拖拽手柄逻辑
  useEffect(() => {
    if (!draggingSplit) return
    const onMove = (e: MouseEvent) => {
      const rect = shellRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const pct = ((e.clientX - rect.left) / rect.width) * 100
      const clamped = Math.max(35, Math.min(75, pct))
      setSplitRatio(clamped)
    }
    const onUp = () => {
      setDraggingSplit(false)
      try {
        localStorage.setItem(SPLIT_RATIO_KEY, String(Math.round(splitRatio)))
      } catch {}
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [draggingSplit, splitRatio])

  // 键盘快捷键：T 切左栏模式，] 收起/展开右栏，⌘F/Ctrl+F 文内搜索，Esc 关闭浮层
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && effectiveLeftMode === 'text') {
        if (document.activeElement === searchInputRef.current) return
        e.preventDefault()
        setSearchOpen(true)
        window.setTimeout(() => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }, 20)
        return
      }
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        if (e.key === 'Escape') {
          setSearchOpen(false)
          setTocOpen(false)
        }
        return
      }
      if ((e.key === 't' || e.key === 'T') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isStructureParsing || isParseFailed) return
        e.preventDefault()
        setTextSelection(null)
        onLeftModeChange(leftMode === 'text' ? 'pdf' : 'text')
      } else if (e.key === ']' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        setFocusCollapsed((v) => !v)
      } else if (e.key === 'Escape') {
        setActiveSymbol(null)
        dismissTextSelection()
        setTocOpen(false)
        setTypoOpen(false)
        setSearchOpen(false)
        if (qaHistoryOpen) setQaHistoryOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [leftMode, effectiveLeftMode, isStructureParsing, isParseFailed, onLeftModeChange, dismissTextSelection, qaHistoryOpen, setQaHistoryOpen])

  // 精简章节目录（过滤段首句误判、正文与附录分组、融合热力标签）
  const relevanceMap = useMemo(() => {
    const map = new Map<string, 'must' | 'skim' | 'skip' | 'unrated'>()
    const rel = liveCards.cardsView?.cards.relevance?.result?.content as RelevanceContent | undefined
    for (const u of rel?.units ?? []) {
      map.set(u.section_id, u.level)
    }
    return map
  }, [liveCards.cardsView])

  const cleanTocSections = useMemo(() => {
    const raw = sections.filter((s) => !isRunInSentenceHeading(s))
    const q = tocQuery.trim().toLowerCase()
    const filtered = q
      ? raw.filter((s) => formatSectionLabel(s).toLowerCase().includes(q) || String(s.page ?? '').includes(q))
      : raw
    const main = filtered.filter((s) => !isAppendixSection(s.title, s.in_appendix))
    const appendix = filtered.filter((s) => isAppendixSection(s.title, s.in_appendix))
    return { main, appendix, total: raw.length }
  }, [sections, tocQuery])

  const activeSectionObj = useMemo(
    () => sections.find((s) => s.section_id === effectiveSectionId) ?? sections[0] ?? null,
    [sections, effectiveSectionId],
  )

  const pdfOutlineFallback = useMemo<OutlineItem[]>(
    () =>
      sections
        .filter((s) => !isRunInSentenceHeading(s))
        .map((s) => ({
          id: s.section_id,
          title: formatSectionLabel(s),
          level: Math.min(3, Math.max(1, s.level)),
          page: s.page,
        })),
    [sections],
  )

  const totalPages = doc?.metadata.page_count ?? pageImages.length

  const modulesCard = liveCards.modulesCard
  const symbolsCard = liveCards.symbolsCard
  const modulesState = modulesCard?.state ?? (loading ? 'running' : 'missing')
  const symbolsState = symbolsCard?.state ?? (loading ? 'running' : 'missing')
  const modelLabelOf = (card: typeof modulesCard) =>
    card?.result?.model ? `${card.result.model.provider}/${card.result.model.model}` : null

  const isDirectPdfViewer = effectiveLeftMode === 'pdf' && pageImages.length === 0 && Boolean(viewerReady || doc)
  const shellStyle: React.CSSProperties = !focusCollapsed
    ? ({
        '--deepread-left-pct': `${splitRatio}%`,
      } as React.CSSProperties)
    : {}

  return (
    <main
      ref={shellRef}
      className={`deepread-shell${focusCollapsed ? ' focus-collapsed' : ''}${draggingSplit ? ' is-resizing' : ''}`}
      style={shellStyle}
      data-mobile-pane={mobilePane}
    >
      <h1 className="sr-only">{paperTitle} — 精读</h1>

      {/* Mobile pane switch (<= 960px) */}
      <div className="deepread-mobile-tabs">
        <div className="segmented" role="tablist" aria-label="精读分栏切换" style={{ width: '100%' }}>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'source'}
            className="segmented-item"
            style={{ flex: 1 }}
            onClick={() => setMobilePane('source')}
          >
            原文与图表
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'focus'}
            className="segmented-item"
            style={{ flex: 1 }}
            onClick={() => setMobilePane('focus')}
          >
            焦点精读栏
          </button>
        </div>
      </div>

      {/* LEFT PANE: SourcePane (排版原文 | PDF 原版) */}
      <section className="pdf-pane" aria-label="论文原文阅读区" data-testid="source-pane">
        <div className="pane-toolbar">
          <div className="pane-toolbar-left">
            <div className="segmented" role="tablist" aria-label="原文视图模式">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveLeftMode === 'text'}
                disabled={isStructureParsing || isParseFailed}
                className="segmented-item"
                onClick={() => onLeftModeChange('text')}
              >
                排版原文
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveLeftMode === 'pdf'}
                className="segmented-item"
                onClick={() => onLeftModeChange('pdf')}
              >
                PDF 原版
              </button>
            </div>

            {effectiveLeftMode === 'text' && sections.length > 0 && (
              <button
                type="button"
                className={`icon-btn toc-toolbar-btn${tocOpen ? ' active' : ''}`}
                aria-expanded={tocOpen}
                onClick={() => {
                  setTocOpen((v) => !v)
                  setTypoOpen(false)
                }}
                data-testid="text-toc-trigger"
                title="打开章节目录（随时导航，不随滚动消失）"
              >
                <Icon name="toc" size={14} />
                <span className="toc-toolbar-label">
                  {activeSectionObj ? formatSectionLabel(activeSectionObj) : `目录 (${cleanTocSections.total})`}
                </span>
                <Icon name="chevron-down" size={13} />
              </button>
            )}
          </div>

          <div className="pane-toolbar-right">
            {effectiveLeftMode === 'text' && (
              <>
                <button
                  type="button"
                  className={`icon-btn icon-btn-square${searchOpen ? ' active' : ''}`}
                  aria-label="文内搜索"
                  title="文内全文搜索 (⌘F / Ctrl+F)"
                  onClick={() => {
                    setSearchOpen((v) => {
                      const next = !v
                      if (next) window.setTimeout(() => searchInputRef.current?.focus(), 20)
                      return next
                    })
                  }}
                >
                  <Icon name="search" size={15} />
                </button>

                <div className="overflow-menu-wrap">
                  <button
                    type="button"
                    className={`icon-btn typo-btn${typoOpen ? ' active' : ''}`}
                    aria-label="排版设置"
                    aria-expanded={typoOpen}
                    title="调整字号、版心宽度与字体"
                    onClick={() => {
                      setTypoOpen((v) => !v)
                      setTocOpen(false)
                    }}
                  >
                    Aa
                  </button>
                  {typoOpen && (
                    <div className="overflow-menu typo-popover" role="dialog" aria-label="阅读排版偏好">
                      <div className="typo-row">
                        <span className="typo-label">字号</span>
                        <div className="typo-pills">
                          {[14, 15.5, 17, 19].map((sz) => (
                            <button
                              key={sz}
                              type="button"
                              className={`typo-pill${typography.fontSize === sz ? ' active' : ''}`}
                              onClick={() => updateTypography({ fontSize: sz })}
                            >
                              {sz === 14 ? '小' : sz === 15.5 ? '标准' : sz === 17 ? '大' : '特大'}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="typo-row">
                        <span className="typo-label">版心</span>
                        <div className="typo-pills">
                          {[
                            { w: 680, label: '窄' },
                            { w: 760, label: '中' },
                            { w: 920, label: '宽' },
                          ].map((opt) => (
                            <button
                              key={opt.w}
                              type="button"
                              className={`typo-pill${typography.sheetWidth === opt.w ? ' active' : ''}`}
                              onClick={() => updateTypography({ sheetWidth: opt.w })}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="typo-row">
                        <span className="typo-label">字体</span>
                        <div className="typo-pills">
                          <button
                            type="button"
                            className={`typo-pill${typography.fontFamily === 'serif' ? ' active' : ''}`}
                            onClick={() => updateTypography({ fontFamily: 'serif' })}
                          >
                            衬线
                          </button>
                          <button
                            type="button"
                            className={`typo-pill${typography.fontFamily === 'sans' ? ' active' : ''}`}
                            onClick={() => updateTypography({ fontFamily: 'sans' })}
                          >
                            无衬线
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            <button
              type="button"
              className={`icon-btn focus-toggle-btn${focusCollapsed ? ' active' : ''}`}
              aria-label={focusCollapsed ? '展开右侧辅助栏' : '收起右侧辅助栏进入专注阅读'}
              title={focusCollapsed ? '展开右栏 (])' : '收起右栏专注阅读 (])'}
              onClick={() => setFocusCollapsed((v) => !v)}
            >
              <Icon name="sidebar" size={15} />
              <span className="focus-toggle-text">{focusCollapsed ? '展开辅助栏' : '专注阅读'}</span>
            </button>
          </div>
        </div>

        {/* 文内全文搜索条（穿透虚拟化） */}
        {effectiveLeftMode === 'text' && searchOpen && (
          <div className="inpaper-search-bar" role="search" aria-label="文内全文搜索">
            <Icon name="search" size={14} style={{ color: 'var(--fg-muted)', flexShrink: 0 }} />
            <input
              ref={searchInputRef}
              type="search"
              className="inpaper-search-input"
              placeholder="在整篇论文中搜索关键词（Enter 下一处 / Shift+Enter 上一处）…"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                setSearchIdx(0)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchMatches.length > 0) {
                  e.preventDefault()
                  jumpToSearchHit(e.shiftKey ? safeSearchIdx - 1 : safeSearchIdx + 1)
                } else if (e.key === 'Escape') {
                  setSearchOpen(false)
                }
              }}
            />
            {searchQuery.trim() && (
              <span className="inpaper-search-count">
                {searchMatches.length > 0 ? `${safeSearchIdx + 1} / ${searchMatches.length}` : '0 结果'}
              </span>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-square"
              style={{ width: 28, height: 28, minHeight: 28 }}
              disabled={searchMatches.length === 0}
              aria-label="上一处匹配"
              onClick={() => jumpToSearchHit(safeSearchIdx - 1)}
            >
              <Icon name="chevron-left" size={14} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-square"
              style={{ width: 28, height: 28, minHeight: 28 }}
              disabled={searchMatches.length === 0}
              aria-label="下一处匹配"
              onClick={() => jumpToSearchHit(safeSearchIdx + 1)}
            >
              <Icon name="chevron-right" size={14} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-square"
              style={{ width: 28, height: 28, minHeight: 28 }}
              aria-label="关闭搜索"
              onClick={() => setSearchOpen(false)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}

        {/* 结构解析中自动退到 PDF 原版的提示条（规格 §3.3） */}
        {isStructureParsing && (
          <div className="parsing-fallback-banner" role="status" data-testid="structure-parsing-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="clock" size={15} />
              <span>排版原文解析中，已自动切换为 PDF 原版阅读；解析完成后将自动开放切换。</span>
            </div>
            {onRetryLoad && (
              <button type="button" className="btn-ghost" style={{ padding: '4px 10px' }} onClick={onRetryLoad}>
                <Icon name="retry" size={14} />
                刷新状态
              </button>
            )}
          </div>
        )}

        {isParseFailed && (
          <div className="parsing-fallback-banner" role="alert" data-testid="parse-failed-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="alert" size={15} />
              <span>论文解析失败，排版原文不可用；PDF 原版仍可阅读。</span>
            </div>
            {onRetryParse && (
              <button type="button" className="btn-ghost" style={{ padding: '4px 10px' }} onClick={onRetryParse}>
                <Icon name="retry" size={14} />
                重试解析
              </button>
            )}
          </div>
        )}

        <div className="source-pane-body">
          {/* 固定浮层章节目录（不随滚动消失，含搜索、热力点、附录分组） */}
          {effectiveLeftMode === 'text' && tocOpen && sections.length > 0 && (
            <nav className="toc-overlay-drawer" aria-label="论文排版原文目录" data-testid="text-toc">
              <div className="toc-overlay-head">
                <strong>章节目录（{cleanTocSections.total}）</strong>
                <button
                  type="button"
                  className="icon-btn icon-btn-square"
                  style={{ width: 28, height: 28, minHeight: 28 }}
                  aria-label="关闭目录"
                  onClick={() => setTocOpen(false)}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="toc-overlay-search">
                <input
                  type="search"
                  className="qa-input"
                  style={{ width: '100%', padding: '5px 10px', fontSize: 13.5 }}
                  placeholder="筛选章节名或页码…"
                  value={tocQuery}
                  onChange={(e) => setTocQuery(e.target.value)}
                />
              </div>
              <div className="toc-overlay-list">
                {cleanTocSections.main.map((sec) => {
                  const isCurrent = effectiveSectionId === sec.section_id
                  const heat = relevanceMap.get(sec.section_id)
                  return (
                    <button
                      key={sec.section_id}
                      type="button"
                      className={`toc-item level-${Math.min(3, sec.level)}${isCurrent ? ' active' : ''}`}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        const targetBlock = blocksById.has(sec.section_id)
                          ? sec.section_id
                          : blocks.find((b) => b.section_path.includes(sec.section_id))?.block_id ?? null
                        executeJump({ blockId: targetBlock, sectionId: sec.section_id, originLabel: '章节目录', recordBack: false })
                        setTocOpen(false)
                      }}
                    >
                      <span className="toc-item-left">
                        {heat && heat !== 'unrated' && heat !== 'skip' && (
                          <span
                            className={`toc-heat-dot heat-${heat}`}
                            title={heat === 'must' ? '必读' : '略读'}
                          />
                        )}
                        <span className="toc-item-title">{formatSectionLabel(sec)}</span>
                      </span>
                      {sec.page && <span className="toc-item-page">p.{sec.page}</span>}
                    </button>
                  )
                })}

                {cleanTocSections.appendix.length > 0 && (
                  <div className="toc-appendix-group">
                    <button
                      type="button"
                      className="toc-appendix-toggle"
                      aria-expanded={tocAppendixOpen || Boolean(tocQuery.trim())}
                      onClick={() => setTocAppendixOpen((v) => !v)}
                    >
                      <Icon name={tocAppendixOpen || tocQuery.trim() ? 'chevron-down' : 'chevron-right'} size={13} />
                      <span>附录与补充材料（{cleanTocSections.appendix.length} 节）</span>
                    </button>
                    {(tocAppendixOpen || Boolean(tocQuery.trim())) &&
                      cleanTocSections.appendix.map((sec) => {
                        const isCurrent = effectiveSectionId === sec.section_id
                        return (
                          <button
                            key={sec.section_id}
                            type="button"
                            className={`toc-item level-2${isCurrent ? ' active' : ''}`}
                            aria-current={isCurrent ? 'true' : undefined}
                            onClick={() => {
                              const targetBlock = blocksById.has(sec.section_id)
                                ? sec.section_id
                                : blocks.find((b) => b.section_path.includes(sec.section_id))?.block_id ?? null
                              executeJump({ blockId: targetBlock, sectionId: sec.section_id, originLabel: '附录目录', recordBack: false })
                              setTocOpen(false)
                            }}
                          >
                            <span className="toc-item-title">{formatSectionLabel(sec)}</span>
                            {sec.page && <span className="toc-item-page">p.{sec.page}</span>}
                          </button>
                        )
                      })}
                  </div>
                )}
              </div>
            </nav>
          )}

          {isDirectPdfViewer ? (
            /* PDF 原版模式：直接占满左栏，彻底消灭双重滚动条与工具栏滚丢 */
            <div className="pdf-viewer-direct" data-testid="pdf-mode-view">
              <PdfViewer
                ref={pdfViewerRef}
                url={client.viewerPdfUrl(paperId)}
                outlineFallback={pdfOutlineFallback}
                onReadingPositionChange={handlePdfViewerPos}
                v02Actions
                hasActiveProfile={hasActiveProfile}
                noProfileMessage={noProfileMessage}
                modelConfigured={modelConfigured}
                onGuideToSettings={handleGuideToSettings}
                onSelectionAction={qaClient ? handleSelectionAction : undefined}
              />
            </div>
          ) : (
            <div
              ref={pdfScrollRef}
              className="pdf-scroll"
              onMouseUp={syncTextSelection}
              onKeyUp={(e) => {
                if (e.key !== 'Escape') syncTextSelection()
              }}
            >
              {effectiveLeftMode === 'text' ? (
                error && blocks.length === 0 ? (
                  <article className="paper-sheet">
                    <div className="block-unverified" role="alert" data-testid="deepread-error">
                      <div className="encoding-label unverified">
                        {error.code === 'NOT_FOUND' ? '论文不存在 (404)' : `原文加载失败 (${error.code})`}
                      </div>
                      <p style={{ margin: '6px 0 12px', fontSize: 14 }}>{error.message}</p>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        {error.code === 'NOT_FOUND' && onBackToShelf ? (
                          <button type="button" className="btn-primary" onClick={onBackToShelf}>
                            返回书架
                          </button>
                        ) : (
                          onRetryLoad && (
                            <button type="button" className="btn-ghost" onClick={onRetryLoad}>
                              <Icon name="retry" size={14} />
                              重试加载
                            </button>
                          )
                        )}
                        <button type="button" className="btn-ghost" onClick={() => onLeftModeChange('pdf')}>
                          先看 PDF 原版
                        </button>
                      </div>
                    </div>
                  </article>
                ) : !error && loading && blocks.length === 0 ? (
                  <article className="paper-sheet">
                    <div style={{ padding: '32px 0', color: 'var(--fg-muted)', textAlign: 'center' }}>
                      排版原文加载中…
                    </div>
                  </article>
                ) : (
                  <TextModeView
                    blocks={blocks}
                    blocksById={blocksById}
                    structure={structure}
                    totalPages={totalPages}
                    activeBlockId={effectiveBlockId}
                    activeSectionId={effectiveSectionId}
                    flashingBlockId={flashingBlockId}
                    highlightedCellId={highlightedCellId}
                    highlightToken={highlightToken}
                    forcedBlockIds={activeSearchBlock ? [activeSearchBlock.block_id] : []}
                    searchHitBlockId={activeSearchBlock?.block_id ?? null}
                    typography={typography}
                    symbolByBlock={symbolRegistry.byBlockId}
                    activeSymbolKey={activeSymbol?.source === 'text' ? activeSymbol.key : null}
                    onSelectBlock={(blockId, secId) => {
                      setActiveBlockId(blockId)
                      if (secId) setActiveSectionId(secId)
                      onBlockChange?.(blockId)
                    }}
                    onSelectSymbol={(key) => setActiveSymbol(key ? { key, source: 'text' } : null)}
                    onJumpToSection={(sectionId) => {
                      const targetBlock = blocksById.has(sectionId)
                        ? sectionId
                        : blocks.find((b) => b.section_path.includes(sectionId))?.block_id ?? null
                      executeJump({
                        blockId: targetBlock,
                        sectionId,
                        originLabel: '章节目录',
                        recordBack: false,
                      })
                    }}
                    onJumpToBlock={(blockId, originLabel) => {
                      executeJump({ blockId, originLabel, recordBack: true })
                    }}
                    onInvalidAnchor={(msg) => onNotify?.(msg)}
                    onOpenPdfPage={(page) => {
                      currentPdfPageRef.current = page
                      onPdfPageChange?.(paperId, page)
                      onLeftModeChange('pdf')
                      window.setTimeout(() => pdfViewerRef.current?.scrollToPage(page), 60)
                    }}
                  />
                )
              ) : (
                <div className="pdf-page-img-stack" data-testid="pdf-mode-view">
                  {pageImages.length > 0 ? (
                    pageImages.map((src, idx) => (
                      <div key={src} className="pdf-page-img-card" data-pdf-page={idx + 1}>
                        <div style={{ fontSize: 14, color: '#4D5E60', marginBottom: 6 }}>
                          原始 PDF 第 {idx + 1} 页 / 共 {pageImages.length} 页
                        </div>
                        <img
                          src={src}
                          alt={`${paperTitle} 原始 PDF 第 ${idx + 1} 页`}
                          loading="lazy"
                          decoding="async"
                          onLoad={idx === 0 ? () => perfEndAfterPaint('import-first-page') : undefined}
                        />
                      </div>
                    ))
                  ) : (
                    <div className="paper-sheet" style={{ textAlign: 'center', color: 'var(--fg-muted)' }}>
                      正在等待预览 PDF 生成…
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 可拖拽分栏手柄（桌面端） */}
      {!focusCollapsed && (
        <div
          className="split-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整左右分栏宽度，双击重置"
          title="拖拽调整分栏宽度（双击重置）"
          onMouseDown={(e) => {
            e.preventDefault()
            setDraggingSplit(true)
          }}
          onDoubleClick={() => {
            setSplitRatio(57)
            try {
              localStorage.setItem(SPLIT_RATIO_KEY, '57')
            } catch {}
          }}
        />
      )}

      {/* RIGHT PANE: FocusPane */}
      {!focusCollapsed && (
      <FocusPane
        paperId={paperId}
        structure={structure}
        cardsView={liveCards.cardsView}
        adaptivePlan={adaptivePlan}
        adaptiveEnhancing={adaptiveEnhancing}
        onEnhanceAdaptive={onEnhanceAdaptive}
        initialAdaptiveTab={initialAdaptiveTab}
        egressPlan={egressPlan}
        blocksById={blocksById}
        activeBlockId={effectiveBlockId}
        activeSectionId={effectiveSectionId}
        modulesState={modulesState}
        modulesContent={liveCards.modulesContent}
        modulesError={modulesCard?.error?.message}
        modulesSlow={Boolean(liveCards.slowCards.modules)}
        modulesModelLabel={modelLabelOf(modulesCard)}
        symbolsState={symbolsState}
        symbolsError={symbolsCard?.error?.message}
        symbolsSlow={Boolean(liveCards.slowCards.symbols)}
        symbolsModelLabel={modelLabelOf(symbolsCard)}
        allSymbols={symbolRegistry.all}
        symbolByBlock={symbolRegistry.byBlockId}
        selectedModuleId={selectedModuleId}
        activeSymbolKey={activeSymbol?.key ?? null}
        activeSymbolSource={activeSymbol?.source ?? null}
        onSelectModule={setSelectedModuleId}
        onSelectSymbol={(key, source) => setActiveSymbol(key ? { key, source: source ?? 'table' } : null)}
        onJumpToBlock={(blockId, originLabel, cellId) => {
          executeJump({ blockId, cellId, originLabel, recordBack: true })
        }}
        onInvalidAnchor={(msg) => onNotify?.(msg)}
        onRetryModules={() => void liveCards.retryCard('modules')}
        onRetrySymbols={() => void liveCards.retryCard('symbols')}
        onCancelModules={liveCards.activeTaskIds.modules ? () => void liveCards.cancelCard('modules') : undefined}
        onCancelSymbols={liveCards.activeTaskIds.symbols ? () => void liveCards.cancelCard('symbols') : undefined}
        onOpenSettings={onOpenSettings}
        qaThreadCount={qa.threads.length}
        onOpenQaHistory={qaClient ? () => setQaHistoryOpen(true) : undefined}
        answerBubble={
          bubble ? (
            <AnswerBubble
              selection={bubble.selection}
              action={bubble.action}
              thread={activeBubbleThread}
              running={qa.running}
              failure={qa.failure}
              activeProfileName={effectiveProfileName}
              egressPlan={selectionEgressPlan}
              showFollowupInput={bubble.showFollowupInput}
              blocksById={blocksById}
              structure={structure}
              onToggleFollowupInput={(show) => setBubble((prev) => (prev ? { ...prev, showFollowupInput: show } : prev))}
              onSubmitFollowup={(question, threadId) => {
                void submitAsk({
                  action: 'followup',
                  selection: bubble.selection,
                  question,
                  threadId: threadId ?? bubble.threadId ?? undefined,
                })
              }}
              onRetry={() => {
                if (qa.failure) {
                  void qa.retry()
                } else if (activeBubbleThread) {
                  const lastAssistant = [...activeBubbleThread.messages].reverse().find((m) => m.role === 'assistant')
                  const lastUser = [...activeBubbleThread.messages].reverse().find((m) => m.role === 'user')
                  if (lastAssistant?.task_id && lastUser?.selection) {
                    void qa.retryByTaskId(
                      lastAssistant.task_id,
                      {
                        action: lastUser.action,
                        selection: lastUser.selection,
                        ...(lastUser.question ? { question: lastUser.question } : {}),
                        lang: lastUser.lang,
                        thread_id: activeBubbleThread.id,
                      },
                      activeBubbleThread.id,
                      lastAssistant.id,
                    )
                  }
                }
              }}
              onArchiveToHistory={() => {
                setBubble(null)
                qa.dismissFailure()
                onNotify?.('已收进问答记录，可从焦点栏底部「问答记录」或 ⌘K 找回')
              }}
              onClose={() => {
                setBubble(null)
                qa.dismissFailure()
              }}
              onJumpToBlock={(blockId, originLabel, cellId) => {
                executeJump({ blockId, cellId, originLabel, recordBack: true })
              }}
              onInvalidAnchor={(msg) => onNotify?.(msg)}
              onOpenSettings={onOpenSettings}
            />
          ) : undefined
        }
      />
      )}

      {/* 排版原文划词浮条（≥ 2 字符出现，选区上方/空间不足翻转下方） */}
      {effectiveLeftMode === 'text' && textSelection && qaClient && (
        <SelectionToolbarV2
          selection={textSelection}
          hasActiveProfile={hasActiveProfile}
          noProfileMessage={noProfileMessage}
          modelConfigured={modelConfigured}
          onAction={handleSelectionAction}
          onGuideToSettings={handleGuideToSettings}
        />
      )}

      {/* 本篇问答记录抽屉（不常驻，从焦点栏底部或 ⌘K 打开） */}
      <QaHistoryDrawer
        open={qaHistoryOpen}
        threads={qa.threads}
        loading={qa.loading}
        activeProfileName={effectiveProfileName}
        blocksById={blocksById}
        structure={structure}
        onClose={() => setQaHistoryOpen(false)}
        onContinueThread={handleContinueThread}
        onRetryTurn={(thread, userMsg, assistantMsg) => {
          if (!assistantMsg.task_id || !userMsg.selection) return
          setMobilePane('focus')
          setBubble({
            selection: userMsg.selection,
            action: userMsg.action,
            threadId: thread.id,
            showFollowupInput: false,
          })
          void qa.retryByTaskId(
            assistantMsg.task_id,
            {
              action: userMsg.action,
              selection: userMsg.selection,
              ...(userMsg.question ? { question: userMsg.question } : {}),
              lang: userMsg.lang,
              thread_id: thread.id,
            },
            thread.id,
            assistantMsg.id,
          )
        }}
        onJumpToBlock={(blockId, originLabel, cellId) => {
          executeJump({ blockId, cellId, originLabel, recordBack: true })
        }}
        onInvalidAnchor={(msg) => onNotify?.(msg)}
      />

      {/* 划词首次发送确认（复用 M4/M5 EgressConsentDialog 与 /egress 流程） */}
      <EgressConsentDialog
        open={qaConsentOpen}
        plan={qaConsentPlan}
        errorMessage={qaConsentError}
        busy={qaConsentBusy}
        confirmLabel="确认发送并继续回答"
        busyLabel="正在确认并发送…"
        description="确认后将记住该模型服务的发送许可，并立即继续本次划词回答。你可随时在设置抽屉撤销。"
        onConfirm={() => void confirmQaEgress()}
        onRetryPlan={() => void prepareQaConsentPlan(pendingAskRef.current?.action)}
        onClose={() => {
          setQaConsentOpen(false)
          pendingAskRef.current = null
        }}
      />
    </main>
  )
}
