import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AdaptiveWidgetId, AdaptiveWorkspacePlan } from './api/adaptiveTypes'
import { ApiContext } from './api/context'
import { isAbortError, toApiError } from './api/errors'
import type { ApiMode } from './api'
import type { ApiClient, ApiError, NormalizedPaperDoc, TaskProgress } from './api/types'
import type {
  CardsView,
  EgressPlan,
  MockDemoState,
  PaperV2,
  ReadingState,
  RelevanceContent,
  Structure,
} from './api/v02Types'
import { ChromeContext } from './components/chrome'
import { ConnectionBanner } from './components/ConnectionBanner'
import { CommandPalette } from './components/CommandPalette'
import { ErrorBoundary } from './components/ErrorBoundary'
import { JumpBackToast } from './components/JumpBackToast'
import { SettingsDrawer } from './components/SettingsDrawer'
import { PerfPanel } from './components/PerfPanel'
import { PaperTextureOverlay } from './components/PaperMargins'
import { SplashCurtain } from './components/SplashCurtain'
import { Toast } from './components/Toast'
import { TopBar } from './components/TopBar'
import { GuideConfigProvider } from './guide/GuideConfigProvider'
import type { GuideClient } from './guide/types'
import { startConnectionMonitor } from './lib/connectivity'
import type { PdfPageIntent, PdfPageIntentSource } from './lib/pdfPageState'
import { perfCacheOfNavigation, perfCancel, perfEndAfterPaint, PERF_PANEL_ENABLED, perfStart } from './lib/perf'
import {
  loadCachedReadingPosition,
  saveCachedReadingPosition,
  toReadingPatch,
  type CachedReadingPosition,
} from './lib/readingCache'
import { routeHref } from './lib/route'
import { navigate, useRoute } from './lib/useRoute'
import { BookshelfPage } from './pages/BookshelfPage'
import { DeepReadPage } from './pages/DeepReadPage'
import { PanoramaPage } from './pages/PanoramaPage'
import { ProfileApiContext } from './profile/context'
import { ProfilePage } from './profile/ProfilePage'
import { useActiveProfileStatus } from './profile/useActiveProfileStatus'
import type { ProfileClient } from './profile/types'
import { QaContext } from './qa/context'
import type { QaClient } from './qa/types'
import { ThemeProvider } from './theme/ThemeProvider'

interface JumpHistoryEntry {
  view: 'panorama' | 'read'
  paperId: string
  blockId?: string
  leftMode?: 'text' | 'pdf'
  scrollY: number
  pdfPage?: number
  label: string
}

export interface PendingCellJump {
  key: number
  paperId: string
  blockId: string
  cellId?: string
}

export function App({
  client,
  guideClient = null,
  profileClient: baseProfileClient = null,
  qaClient = null,
  apiMode,
  onChangeApiMode,
}: {
  client: ApiClient
  /** F2 导览客户端；不传时精读室只显示章节（与 F1 一致） */
  guideClient?: GuideClient | null
  /** F4 研究画像客户端 */
  profileClient?: ProfileClient | null
  /** F3 局部问答客户端 */
  qaClient?: QaClient | null
  apiMode?: ApiMode
  /** 仅开发模式传入 */
  onChangeApiMode?: (mode: ApiMode) => void
}) {
  const route = useRoute()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [addModalOpen, setAddModalOpen] = useState(false)
  const [qaHistoryOpen, setQaHistoryOpen] = useState(false)
  const [perfOpen, setPerfOpen] = useState(false)
  const [demoState, setDemoState] = useState<MockDemoState>('normal')
  const [leftMode, setLeftMode] = useState<'text' | 'pdf'>('text')
  const [jumpStack, setJumpStack] = useState<JumpHistoryEntry[]>([])
  const [jumpToastVisible, setJumpToastVisible] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<number | null>(null)
  const gPressedAt = useRef<number>(0)

  // Data loaded strictly through ApiClient (zero direct fixture imports)
  const [shelfPapers, setShelfPapers] = useState<PaperV2[]>([])
  const [shelfLoading, setShelfLoading] = useState(true)
  const [taskProgressByPaper, setTaskProgressByPaper] = useState<Record<string, TaskProgress>>({})
  const [taskErrorByPaper, setTaskErrorByPaper] = useState<Record<string, ApiError>>({})
  // 当前画像（名称 / 是否有可用条目 / id@revision）的唯一数据源：经 ProfileApiContext 下发的 client
  // 在激活、切换、保存、合并、删除后统一重新派生，SettingsDrawer 与画像页无需各自回传状态（M-1-R）。
  const {
    client: profileClient,
    status: profileStatus,
    refresh: refreshProfileStatus,
  } = useActiveProfileStatus(baseProfileClient)
  const profileUsable = profileStatus.usable
  const [restoreScroll, setRestoreScroll] = useState<{ key: number; scrollY: number; pdfPage?: number } | null>(null)
  const [pendingCellJump, setPendingCellJump] = useState<PendingCellJump | null>(null)
  const [restoredAnchor, setRestoredAnchor] = useState<{ paperId: string; blockId?: string; offset: number }>({
    paperId: '',
    offset: 0,
  })
  // 学科模板改动后重新载入当前论文页（依赖模板的卡片因此变为过期并重新读取）
  const [templateEpoch, setTemplateEpoch] = useState(0)
  const templateReloadRef = useRef(false)
  // 精读页 PDF 页码的唯一意图源：open / block / manual / external 四种来源，应用一次后清除。
  // 见 lib/pdfPageState.ts；不再保留「已消费但本次挂载继续使用」的第二份页码状态。
  const [pdfIntent, setPdfIntent] = useState<PdfPageIntent | null>(null)
  const pdfIntentSeqRef = useRef(0)
  /** 最近一次 URL ?b= 已处理过的块：区分地址栏同步（滚动产生）与真正的块跳转，避免反复回滚 */
  const lastUrlBlockRef = useRef<string | null>(null)
  /** 本次进入 read 是否已完成「初次打开恢复」判定（含无页码可恢复的情况） */
  const readEntryPaperRef = useRef<string | null>(null)
  /** 失效 ?b= 已回退过的 key（paperId:blockId），防止同一个坏链接反复产生 open 意图 */
  const invalidBlockFallbackRef = useRef<string | null>(null)
  /** 已下发过页码意图的块入口 key（paperId:blockId）：意图落地前不放行 PDF 位置上报 */
  const blockIntentIssuedRef = useRef<string | null>(null)
  /** 模板切换导致精读页重挂载时，优先用重挂载前上报的当前页恢复一次 */
  const remountRestoreRef = useRef(false)
  /** 精读页上报的当前 PDF 页：手动切回 PDF 时作为 manual 意图的页码 */
  const currentPdfPageRef = useRef<{ paperId: string; page: number } | null>(null)
  const restoreCounterRef = useRef(0)
  const jumpCounterRef = useRef(0)
  const autoOpenPapersRef = useRef(new Set<string>())
  const subscribedTasksRef = useRef(new Map<string, () => void>())
  const latestReadingRef = useRef<{ paperId: string; pos: CachedReadingPosition } | null>(null)
  const readingSyncTimerRef = useRef<number | null>(null)
  const routeRef = useRef(route)
  useEffect(() => {
    routeRef.current = route
  }, [route])
  const [paperState, setPaperState] = useState<{
    paperId: string | null
    loading: boolean
    doc: NormalizedPaperDoc | null
    structure: Structure | null
    cardsView: CardsView | null
    adaptivePlan: AdaptiveWorkspacePlan | null
    egressPlan: EgressPlan | null
    readingState: ReadingState | null
    error: ApiError | null
    cardsError: ApiError | null
  }>({
    paperId: null,
    loading: false,
    doc: null,
    structure: null,
    cardsView: null,
    adaptivePlan: null,
    egressPlan: null,
    readingState: null,
    error: null,
    cardsError: null,
  })
  const [adaptiveEnhancing, setAdaptiveEnhancing] = useState(false)
  const [pendingAdaptiveTab, setPendingAdaptiveTab] = useState<{ paperId: string; tab: 'context' | AdaptiveWidgetId } | null>(null)
  const [splashReplay, setSplashReplay] = useState(0)
  const [reloadTick, setReloadTick] = useState(0)
  const restoredPaperIdRef = useRef<string | null>(null)

  /** 产生一次性 PDF 页码意图；同一时刻只保留最新一条。 */
  const issuePdfIntent = useCallback(
    (paperId: string, page: number, source: PdfPageIntentSource, blockId?: string) => {
      pdfIntentSeqRef.current += 1
      setPdfIntent({ seq: pdfIntentSeqRef.current, paperId, page, source, blockId })
    },
    [],
  )

  const clearPdfIntent = useCallback(() => setPdfIntent(null), [])

  /** DeepReadPage 已应用并完成一次定位：按 seq 精确清除，避免误删更新的导航意图。 */
  const handlePdfIntentConsumed = useCallback((seq: number) => {
    setPdfIntent((cur) => (cur && cur.seq === seq ? null : cur))
  }, [])

  /** 精读页当前页变化：manual 切回 PDF 时从这里取“当前页”，不依赖可能延迟的 reading-state。 */
  const handlePdfPageChange = useCallback((paperId: string, page: number) => {
    if (Number.isFinite(page) && page > 0) currentPdfPageRef.current = { paperId, page }
  }, [])

  const openSettings = useCallback(() => setSettingsOpen(true), [])
  const closeSettings = useCallback(() => setSettingsOpen(false), [])
  const chrome = useMemo(() => ({ openSettings, mockMode: client.kind === 'mock' }), [openSettings, client.kind])

  const notify = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr))
    }, 3200)
  }, [])

  const refreshShelf = useCallback(
    (signal?: AbortSignal) => {
      return client
        .listPapers({ signal, v02: true })
        .then((items) => {
          setShelfPapers(items)
          setShelfLoading(false)
          return items
        })
        .catch(() => {
          if (!signal?.aborted) setShelfLoading(false)
          return [] as PaperV2[]
        })
    },
    [client],
  )

  const trackImportTask = useCallback(
    (paperId: string, taskId: string, autoOpenOnDone: boolean) => {
      if (autoOpenOnDone) autoOpenPapersRef.current.add(paperId)
      if (subscribedTasksRef.current.has(taskId)) return
      let viewerRefreshed = false
      const pollFallback = () => {
        subscribedTasksRef.current.delete(taskId)
        let attempts = 0
        let stopped = false
        let timerId: number | null = null
        const stopPoll = () => {
          stopped = true
          if (timerId !== null) {
            window.clearTimeout(timerId)
            timerId = null
          }
        }
        subscribedTasksRef.current.set(taskId, stopPoll)
        const scheduleNext = () => {
          if (!stopped && attempts < 400) {
            timerId = window.setTimeout(check, 1500)
          } else {
            subscribedTasksRef.current.delete(taskId)
          }
        }
        const check = () => {
          if (stopped) return
          attempts += 1
          void client
            .getTask(taskId)
            .then((t) => {
              if (stopped) return
              setTaskProgressByPaper((prev) => ({ ...prev, [paperId]: t.progress }))
              if (t.status === 'succeeded') {
                stopPoll()
                subscribedTasksRef.current.delete(taskId)
                setTaskErrorByPaper((prev) => {
                  const next = { ...prev }
                  delete next[paperId]
                  return next
                })
                void refreshShelf().then(() => {
                  if (autoOpenPapersRef.current.has(paperId)) {
                    autoOpenPapersRef.current.delete(paperId)
                    if (routeRef.current.name === 'library') {
                      navigate({ name: 'reader', paperId, view: 'panorama' })
                    }
                  }
                })
              } else if (t.status === 'failed' && t.error) {
                stopPoll()
                subscribedTasksRef.current.delete(taskId)
                autoOpenPapersRef.current.delete(paperId)
                setTaskErrorByPaper((prev) => ({ ...prev, [paperId]: t.error! }))
                void refreshShelf()
              } else {
                if (t.progress.phase === 'publish_viewer' && !viewerRefreshed) {
                  viewerRefreshed = true
                  void refreshShelf()
                }
                scheduleNext()
              }
            })
            .catch(() => {
              // 瞬时网络波动不终止轮询，继续重试直到达到上限或组件卸载
              scheduleNext()
            })
        }
        check()
      }

      const unsub = client.subscribeTask(taskId, {
        onEvent: (ev) => {
          if (ev.type === 'progress') {
            setTaskProgressByPaper((prev) => ({ ...prev, [paperId]: ev.data.progress }))
            if (
              !viewerRefreshed &&
              (ev.data.progress.phase === 'publish_viewer' || ev.data.progress.phase === 'parse')
            ) {
              viewerRefreshed = true
              void refreshShelf()
            }
          } else if (ev.type === 'structure_updated') {
            void refreshShelf()
            if (routeRef.current.name === 'reader' && routeRef.current.paperId === paperId) {
              setReloadTick((t) => t + 1)
              notify('排版原文结构已更新，可切换查看')
            }
          } else if (ev.type === 'done') {
            subscribedTasksRef.current.get(taskId)?.()
            subscribedTasksRef.current.delete(taskId)
            setTaskErrorByPaper((prev) => {
              const next = { ...prev }
              delete next[paperId]
              return next
            })
            void refreshShelf().then(() => {
              if (autoOpenPapersRef.current.has(paperId)) {
                autoOpenPapersRef.current.delete(paperId)
                if (routeRef.current.name === 'library') {
                  navigate({ name: 'reader', paperId, view: 'panorama' })
                }
              }
            })
          } else if (ev.type === 'error') {
            subscribedTasksRef.current.get(taskId)?.()
            subscribedTasksRef.current.delete(taskId)
            autoOpenPapersRef.current.delete(paperId)
            setTaskErrorByPaper((prev) => ({ ...prev, [paperId]: ev.data.error }))
            void refreshShelf()
          }
        },
        onStreamClosed: pollFallback,
        onError: (err) => {
          setTaskErrorByPaper((prev) => ({ ...prev, [paperId]: err }))
          pollFallback()
        },
      })
      subscribedTasksRef.current.set(taskId, unsub)
    },
    [client, refreshShelf, notify],
  )

  // Load bookshelf papers via unified ApiClient.listPapers
  useEffect(() => {
    const ctrl = new AbortController()
    void refreshShelf(ctrl.signal).then((items) => {
      if (ctrl.signal.aborted) return
      for (const p of items) {
        if ((p.status === 'queued' || p.status === 'running') && p.task_id) {
          trackImportTask(p.id, p.task_id, false)
        }
      }
    })
    const tasksMap = subscribedTasksRef.current
    return () => {
      ctrl.abort()
      for (const unsub of tasksMap.values()) unsub()
      tasksMap.clear()
    }
  }, [refreshShelf, trackImportTask])

  const activePaperId = route.name === 'reader' ? route.paperId : undefined
  const paperSubView = route.name === 'reader' ? (route.view ?? 'panorama') : 'panorama'
  const activeBlockId = route.name === 'reader' ? route.blockId : undefined
  /** 仅 read 子路由具备的稳定路由原语，供页码意图 effect 使用（避免依赖每次 render 新建的 route 对象） */
  const readRoutePaperId = route.name === 'reader' && route.view === 'read' ? route.paperId : null
  const readRouteBlockId = route.name === 'reader' && route.view === 'read' ? route.blockId : undefined

  const [prevPaperId, setPrevPaperId] = useState<string | undefined>(activePaperId)
  if (activePaperId !== prevPaperId) {
    setPrevPaperId(activePaperId)
    setJumpStack([])
    setJumpToastVisible(false)
    setQaHistoryOpen(false)
    setPaperState({
      paperId: activePaperId ?? null,
      loading: Boolean(activePaperId),
      doc: null,
      structure: null,
      cardsView: null,
      adaptivePlan: null,
      egressPlan: null,
      readingState: null,
      error: null,
      cardsError: null,
    })
    setRestoreScroll(null)
    setPendingCellJump(null)
    setRestoredAnchor({ paperId: activePaperId ?? '', offset: 0 })
    setPdfIntent(null)
  }

  // 换论文时清空页码意图的辅助 ref（不能在 render 里写 ref）。必须排在页码意图 effect 之前，
  // 保证新论文的 open/block 判定基于全新的 read 入口。
  useEffect(() => {
    lastUrlBlockRef.current = null
    readEntryPaperRef.current = null
    invalidBlockFallbackRef.current = null
    blockIntentIssuedRef.current = null
    remountRestoreRef.current = false
  }, [activePaperId])

  const activePaper = useMemo(
    () => (activePaperId ? shelfPapers.find((p) => p.id === activePaperId) ?? null : null),
    [activePaperId, shelfPapers],
  )

  const currentPaperState =
    paperState.paperId === (activePaperId ?? null)
      ? paperState
      : {
          paperId: activePaperId ?? null,
          loading: Boolean(activePaperId),
          doc: null,
          structure: null,
          cardsView: null,
          adaptivePlan: null,
          egressPlan: null,
          readingState: null,
          error: null,
          cardsError: null,
        }

  const {
    doc: paperDoc,
    structure,
    cardsView,
    adaptivePlan,
    egressPlan: loadedEgressPlan,
    loading: paperLoading,
    error: paperError,
    cardsError,
  } = currentPaperState
  // 画像变更同步期间（usable === null）旧画像下的发送计划立即作废，不等新计划返回（E-1）
  const egressPlan = profileUsable === null ? null : loadedEgressPlan

  // 与 DeepReadPage 的 effectiveLeftMode 判定保持一致：解析中 / 解析失败会强制显示 PDF 原版。
  // open / block 意图不能只看用户偏好的 leftMode，否则“保存为排版原文”的论文在重解析期间
  // 会被第 1 页覆盖阅读位置。
  const isStructureParsing = Boolean(
    (!paperDoc || !structure) &&
      (paperError?.code === 'DOC_NOT_READY' ||
        paperError?.code === 'STRUCTURE_NOT_READY' ||
        activePaper?.status === 'queued' ||
        activePaper?.status === 'running'),
  )
  const isParseFailed = Boolean(
    (!paperDoc || !structure) && activePaper?.status === 'failed' && !isStructureParsing,
  )
  const pdfEffective = leftMode === 'pdf' || isStructureParsing || isParseFailed

  // 应用启动（§6.1）：整页加载起算，书架数据就绪且已绘制即可交互；起步不在书架则放弃该次测量
  useEffect(() => {
    if (route.name !== 'library') {
      perfCancel('app-start')
      return
    }
    if (shelfLoading) return
    return perfEndAfterPaint('app-start', { cache: perfCacheOfNavigation() })
  }, [route.name, shelfLoading])

  // 性能打点（§6.1）：首个可读画面 = 论文数据就绪且当前视图已绘制；视图切换 = 新视图已绘制
  useEffect(() => {
    if (!activePaperId) return
    if (paperError) {
      perfCancel('first-readable')
      perfCancel('resume')
      return
    }
    if (paperLoading || !paperDoc) return
    // 精读页的「恢复阅读位置」由 DeepReadPage 在定位完成后结束；全景页没有可恢复的位置
    // 默认视图（无子路径）可能随后被「恢复上次视图」重定向到精读，所以给重定向一点时间再放弃
    let giveUp: number | undefined
    if (paperSubView === 'panorama') {
      const r = routeRef.current
      if (r.name === 'reader' && r.view === 'panorama') perfCancel('resume')
      else
        giveUp = window.setTimeout(() => {
          const cur = routeRef.current
          if (cur.name !== 'reader' || (cur.view ?? 'panorama') === 'panorama') perfCancel('resume')
        }, 1500)
    }
    // 全景页的终点是裁图加载完成（或降级为图注）：由 FigureHero 结束，这里只处理没有原图可等的情形
    if (paperSubView === 'panorama' && structure && (structure.figures?.length ?? 0) > 0) return () => {
      if (giveUp !== undefined) window.clearTimeout(giveUp)
    }
    const stop = perfEndAfterPaint('first-readable', { view: paperSubView, cache: 'warm' })
    return () => {
      stop()
      if (giveUp !== undefined) window.clearTimeout(giveUp)
    }
  }, [activePaperId, paperLoading, paperDoc, paperError, paperSubView, structure])

  useEffect(() => {
    if (!activePaperId || paperLoading) return
    return perfEndAfterPaint('view-switch', { to: paperSubView, cache: 'warm' })
  }, [activePaperId, paperLoading, paperSubView])

  // Load paper doc, structure, cards, egress plan, and reading-state when viewing a paper
  useEffect(() => {
    if (!activePaperId) return
    const ctrl = new AbortController()
    const opts = { signal: ctrl.signal }

    const loadDoc = client.getPaperDoc(activePaperId, opts)
    const loadStructure = client.getPaperStructure
      ? client.getPaperStructure(activePaperId, opts)
      : Promise.resolve(null)
    const loadCards = client.getPaperCards
      ? client.getPaperCards(activePaperId, opts)
      : Promise.resolve(null)
    const loadAdaptive = client.getPaperAdaptive
      ? client.getPaperAdaptive(activePaperId, opts)
      : Promise.resolve(null)
    const loadEgress = client.getEgressPlan
      ? client.getEgressPlan(activePaperId, 'cards', undefined, opts)
      : Promise.resolve(null)
    const loadReading = client.getReadingState
      ? client.getReadingState(activePaperId, opts)
      : Promise.resolve(null)

    void Promise.allSettled([loadDoc, loadStructure, loadCards, loadEgress, loadReading, loadAdaptive]).then(
      ([docRes, structRes, cardsRes, egressRes, readingRes, adaptiveRes]) => {
        if (ctrl.signal.aborted) return
        const docVal = docRes.status === 'fulfilled' ? docRes.value : null
        const structVal = structRes.status === 'fulfilled' ? structRes.value : null
        const cardsVal = cardsRes.status === 'fulfilled' ? cardsRes.value : null
        const egressVal = egressRes.status === 'fulfilled' ? egressRes.value : null
        const readingVal = readingRes.status === 'fulfilled' ? readingRes.value : null
        const adaptiveVal = adaptiveRes.status === 'fulfilled' ? adaptiveRes.value : null

        let nextError: ApiError | null = null
        if (docRes.status === 'rejected' && !isAbortError(docRes.reason)) {
          nextError = toApiError(docRes.reason)
        } else if (structRes.status === 'rejected' && !isAbortError(structRes.reason)) {
          nextError = toApiError(structRes.reason)
        }

        let nextCardsError: ApiError | null = null
        if (cardsRes.status === 'rejected' && !isAbortError(cardsRes.reason)) {
          nextCardsError = toApiError(cardsRes.reason)
        }

        // Restoration order: compare client_ts vs backend updated_at, then URL ?b= -> winner ->文首
        // Only run restoration once per paper open (never re-scroll on profile/cards refresh)
        const cached = loadCachedReadingPosition(activePaperId)
        const backendHasState = Boolean(readingVal && (readingVal.last_opened_at !== null || readingVal.anchor !== null))
        const backendTs = readingVal?.updated_at ? Date.parse(readingVal.updated_at) : 0
        const useCached = Boolean(cached && (!backendHasState || cached.client_ts > (Number.isFinite(backendTs) ? backendTs : 0)))
        const winner = useCached
          ? {
              view: cached!.view,
              left_mode: cached!.left_mode,
              anchor: cached!.anchor,
              pdf: cached!.pdf,
              max_block_index: cached!.max_block_index,
              scrollY: cached!.scrollY,
              client_ts: cached!.client_ts,
            }
          : readingVal
            ? {
                view: readingVal.view,
                left_mode: readingVal.left_mode,
                anchor: readingVal.anchor,
                pdf: readingVal.pdf,
                max_block_index: readingVal.max_block_index,
                scrollY: cached?.scrollY ?? 0,
                client_ts: Number.isFinite(backendTs) ? backendTs : Date.now(),
              }
            : null

        if (winner) {
          latestReadingRef.current = { paperId: activePaperId, pos: winner }
        }

        if (restoredPaperIdRef.current !== activePaperId) {
          restoredPaperIdRef.current = activePaperId
          if (winner?.left_mode) setLeftMode(winner.left_mode)

          const resolvedAnchor = winner?.anchor ?? null
          const urlBlockId = routeRef.current.name === 'reader' ? routeRef.current.blockId : undefined
          let targetBlockId = urlBlockId
          let targetOffset = 0
          if (urlBlockId && resolvedAnchor?.block_id === urlBlockId) {
            targetOffset = resolvedAnchor.offset ?? 0
          } else if (!urlBlockId && resolvedAnchor) {
            targetBlockId = resolvedAnchor.block_id ?? undefined
            targetOffset = resolvedAnchor.offset ?? 0
            // Fallback by page if doc_version changed and block_id no longer exists
            const readableBlocks = docVal
              ? docVal.blocks.filter((b) => {
                  const role = (b as { role?: string }).role
                  return !role || role === 'body'
                })
              : []
            if (targetBlockId && docVal && !readableBlocks.some((b) => b.block_id === targetBlockId)) {
              const byPage = resolvedAnchor.page ? readableBlocks.find((b) => b.page === resolvedAnchor.page) : undefined
              targetBlockId = byPage?.block_id ?? readableBlocks[0]?.block_id ?? docVal.blocks[0]?.block_id
              targetOffset = 0
            }
          }
          setRestoredAnchor({ paperId: activePaperId, blockId: targetBlockId, offset: targetOffset })

          // If #/paper/<id> has no subpath, restore last view (default panorama on first open)
          if (routeRef.current.name === 'reader' && routeRef.current.view === undefined) {
            const hasReadRecord = Boolean(winner && (winner.anchor || winner.pdf || winner.view === 'deepread'))
            if (hasReadRecord && winner?.view === 'deepread') {
              navigate({ name: 'reader', paperId: activePaperId, view: 'read', blockId: targetBlockId })
            }
          }
        }

        setPaperState({
          paperId: activePaperId,
          loading: false,
          doc: docVal,
          structure: structVal,
          cardsView: cardsVal,
          adaptivePlan: adaptiveVal,
          egressPlan: egressVal,
          readingState: readingVal,
          error: nextError,
          cardsError: nextCardsError,
        })
        // 模板切换触发的重新拉取：新数据到手后再重挂载页面，让各卡片按新缓存键重新初始化。
        // 精读页 key 含 templateEpoch，重挂载后必须重新下发一次页码意图，否则会回到第 1 页
        // 并写回阅读位置；这里清掉入口/块去重，并标记优先用重挂载前的当前页恢复。
        if (templateReloadRef.current) {
          templateReloadRef.current = false
          readEntryPaperRef.current = null
          lastUrlBlockRef.current = null
          invalidBlockFallbackRef.current = null
          blockIntentIssuedRef.current = null
          remountRestoreRef.current = true
          setPdfIntent(null)
          setTemplateEpoch((n) => n + 1)
        }
      },
    )
    return () => ctrl.abort()
  }, [client, activePaperId, demoState, reloadTick])

  // 初次加载与切换页面时也重新同步一次（兜底其它标签页/外部改动）
  useEffect(() => {
    void refreshProfileStatus()
  }, [refreshProfileStatus, route.name])

  // 当前画像换了（切换 / 内容变更 / 删除）：作废旧发送计划，按新画像重拉卡片与计划（不重置阅读位置）
  const profileKey = profileStatus.key
  const loadedProfileKeyRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (profileKey === undefined) return
    const prev = loadedProfileKeyRef.current
    if (prev === undefined) loadedProfileKeyRef.current = profileKey
    if (!activePaperId || prev === undefined || prev === profileKey) return
    const ctrl = new AbortController()
    const opts = { signal: ctrl.signal }
    // 旧画像下的发送计划先作废，避免新计划返回前短暂展示（或在失败时保留）旧画像摘要
    setPaperState((p) => (p.paperId === activePaperId ? { ...p, egressPlan: null } : p))
    const loadCards = client.getPaperCards ? client.getPaperCards(activePaperId, opts) : Promise.resolve(null)
    const loadEgress = client.getEgressPlan
      ? client.getEgressPlan(activePaperId, 'cards', undefined, opts)
      : Promise.resolve(null)
    void Promise.allSettled([loadCards, loadEgress]).then(([cardsRes, egressRes]) => {
      if (ctrl.signal.aborted) return
      loadedProfileKeyRef.current = profileKey
      setPaperState((p) =>
        p.paperId !== activePaperId
          ? p
          : {
              ...p,
              cardsView: cardsRes.status === 'fulfilled' ? cardsRes.value : p.cardsView,
              egressPlan: egressRes.status === 'fulfilled' ? egressRes.value : null,
              cardsError:
                cardsRes.status === 'rejected' && !isAbortError(cardsRes.reason)
                  ? toApiError(cardsRes.reason)
                  : null,
            },
      )
    })
    return () => ctrl.abort()
  }, [client, activePaperId, profileKey])

  // 画像正在变更（usable === null）：依赖画像的发送计划立刻作废（E-1），同步完成后无论 key 是否变化都重拉一次，
  // 避免同步窗口里仍显示旧画像摘要，也避免 key 不变时计划一直为空
  const profileSyncDirtyRef = useRef(false)
  useEffect(() => {
    if (!activePaperId) return
    if (profileUsable === null) {
      profileSyncDirtyRef.current = true
      return
    }
    if (!profileSyncDirtyRef.current || !client.getEgressPlan) return
    profileSyncDirtyRef.current = false
    const ctrl = new AbortController()
    void client
      .getEgressPlan(activePaperId, 'cards', undefined, { signal: ctrl.signal })
      .then((plan) => {
        if (ctrl.signal.aborted) return
        setPaperState((p) => (p.paperId === activePaperId ? { ...p, egressPlan: plan } : p))
      })
      .catch(() => {})
    return () => ctrl.abort()
  }, [client, activePaperId, profileUsable])

  const profileStatusName = profileStatus.name
  const activeProfileName = useMemo(() => {
    if (profileStatusName !== undefined) return profileStatusName
    const rel = cardsView?.cards.relevance?.result?.content as RelevanceContent | undefined
    return rel?.basis === 'profile' ? rel.profile_name : null
  }, [cardsView, profileStatusName])

  const handleDemoStateChange = useCallback(
    (s: MockDemoState) => {
      client.setMockDemoState?.(s)
      setDemoState(s)
      if (s === 'queued') notify('已切换至排队态演示：卡片等待生成中')
      if (s === 'loading') notify('已切换至 AI 加载中演示：原文与原图照常可读')
      if (s === 'timeout') notify('已切换至局部超时演示：可点击卡片内重试')
      if (s === 'normal') notify('已恢复正常态')
    },
    [client, notify],
  )

  const handleRetryLoad = useCallback(() => {
    setPaperState((prev) => ({ ...prev, loading: true, error: null, cardsError: null }))
    setReloadTick((t) => t + 1)
  }, [])

  const handleRetryCard = useCallback(() => {
    if (client.kind === 'mock') {
      client.setMockDemoState?.('normal')
      setDemoState('normal')
    }
    if (activePaperId && client.createPaperCards) {
      void client
        .createPaperCards(activePaperId, { regenerate: true })
        .then(() => {
          setReloadTick((t) => t + 1)
          notify('已重新加载该卡片')
        })
        .catch((err) => {
          const apiErr = toApiError(err)
          setPaperState((prev) => ({ ...prev, cardsError: apiErr }))
          notify(`重试失败：${apiErr.message}`)
        })
    } else {
      setReloadTick((t) => t + 1)
    }
  }, [client, activePaperId, notify])

  // 与本机服务的连接监视（§6.2）：断开时顶部提示，恢复后刷新书架并重取加载失败的论文
  const paperErrorRef = useRef(false)
  useEffect(() => {
    paperErrorRef.current = Boolean(paperError)
  }, [paperError])
  useEffect(() => {
    if (client.kind !== 'http') return
    return startConnectionMonitor({
      onRecovered: () => {
        void refreshShelf()
        if (paperErrorRef.current) setReloadTick((t) => t + 1)
      },
    })
  }, [client.kind, refreshShelf])

  // Global shortcuts: ⌘K / Ctrl+K, G P (panorama), G R (deepread), Esc
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen((prev) => !prev)
        return
      }
      if (e.key === 'Escape') {
        setCmdOpen(false)
        setAddModalOpen(false)
        return
      }
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const key = e.key.toLowerCase()
      const now = Date.now()
      if (key === 'g') {
        gPressedAt.current = now
      } else if (now - gPressedAt.current < 800 && activePaperId) {
        if (key === 'p') {
          gPressedAt.current = 0
          navigate({ name: 'reader', paperId: activePaperId, view: 'panorama' })
        } else if (key === 'r') {
          gPressedAt.current = 0
          navigate({ name: 'reader', paperId: activePaperId, view: 'read', blockId: activeBlockId })
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activePaperId, activeBlockId])

  const handleOpenPanorama = useCallback(
    (paperId: string) => {
      clearPdfIntent()
      navigate({ name: 'reader', paperId, view: 'panorama' })
    },
    [clearPdfIntent],
  )

  const handleOpenDeepRead = useCallback(
    (paperId: string, blockId?: string) => {
      clearPdfIntent()
      navigate({ name: 'reader', paperId, view: 'read', blockId })
    },
    [clearPdfIntent],
  )

  const handleOpenPdf = useCallback(
    (paperId: string) => {
      clearPdfIntent()
      setLeftMode('pdf')
      navigate({ name: 'reader', paperId, view: 'read' })
    },
    [clearPdfIntent],
  )

  const handleContinueLast = useCallback(
    (paperId: string, blockId?: string, view?: 'panorama' | 'deepread') => {
      clearPdfIntent()
      if (view === 'panorama') {
        navigate({ name: 'reader', paperId, view: 'panorama' })
      } else {
        navigate({ name: 'reader', paperId, view: 'read', blockId })
      }
    },
    [clearPdfIntent],
  )

  const handleRetryImport = useCallback(
    (taskId: string, paperId: string) => {
      void client
        .retryTask(taskId)
        .then((accepted) => {
          setTaskErrorByPaper((prev) => {
            const next = { ...prev }
            delete next[paperId]
            return next
          })
          trackImportTask(accepted.paper_id, accepted.task_id, false)
          void refreshShelf()
          notify('已重新提交解析任务')
        })
        .catch((err) => {
          notify(`重试失败：${toApiError(err).message}`)
        })
    },
    [client, trackImportTask, refreshShelf, notify],
  )

  const scheduleReadingSync = useCallback(
    (paperId: string, pos: CachedReadingPosition) => {
      if (latestReadingRef.current && latestReadingRef.current.paperId !== paperId && client.updateReadingState) {
        if (readingSyncTimerRef.current) window.clearTimeout(readingSyncTimerRef.current)
        const old = latestReadingRef.current
        void client.updateReadingState(old.paperId, toReadingPatch(old.pos)).catch(() => {})
      }
      latestReadingRef.current = { paperId, pos }
      saveCachedReadingPosition(paperId, pos)
      if (!client.updateReadingState) return
      if (readingSyncTimerRef.current) window.clearTimeout(readingSyncTimerRef.current)
      readingSyncTimerRef.current = window.setTimeout(() => {
        const latest = latestReadingRef.current
        if (!latest || latest.paperId !== paperId) return
        void client.updateReadingState?.(paperId, toReadingPatch(latest.pos)).catch(() => {})
      }, 2000)
    },
    [client],
  )

  // Flush reading state via sendBeacon on visibilitychange / pagehide
  useEffect(() => {
    const flushBeacon = () => {
      const latest = latestReadingRef.current
      if (!latest || !client.beaconReadingState) return
      client.beaconReadingState(latest.paperId, toReadingPatch(latest.pos))
    }
    const onVisChange = () => {
      if (document.visibilityState === 'hidden') flushBeacon()
    }
    const onPageHide = () => flushBeacon()
    document.addEventListener('visibilitychange', onVisChange)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisChange)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [client])

  const getBaselineReadingPos = useCallback(
    (paperId: string): CachedReadingPosition | null => {
      if (latestReadingRef.current?.paperId === paperId) return latestReadingRef.current.pos
      if (currentPaperState.paperId === paperId && currentPaperState.readingState) {
        const rs = currentPaperState.readingState
        return {
          view: rs.view,
          left_mode: rs.left_mode,
          anchor: rs.anchor,
          pdf: rs.pdf,
          scrollY: 0,
          max_block_index: rs.max_block_index,
          client_ts: Date.now(),
        }
      }
      return loadCachedReadingPosition(paperId)
    },
    [currentPaperState.paperId, currentPaperState.readingState],
  )

  // 离开精读 / 换论文时作废待消费的页码意图；离开期间也清空块跳转去重记忆。
  useEffect(() => {
    if (!readRoutePaperId) {
      lastUrlBlockRef.current = null
      readEntryPaperRef.current = null
      invalidBlockFallbackRef.current = null
      blockIntentIssuedRef.current = null
      remountRestoreRef.current = false
    }
    if (pdfIntent && (!readRoutePaperId || readRoutePaperId !== pdfIntent.paperId)) {
      // 路由派生的清理：只在意图已离开有效上下文时重置，不参与渲染同步
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPdfIntent(null)
    }
  }, [readRoutePaperId, pdfIntent])

  // 初次打开恢复（source=open）：只要精读页实际以 PDF 显示（含解析中/失败被强制 PDF），
  // 就把 reading-state / 本地缓存的页变成一次性意图；每个 read 入口只判定一次。
  useEffect(() => {
    if (!readRoutePaperId) return
    if (readRouteBlockId) {
      readEntryPaperRef.current = null
      return
    }
    if (pdfIntent && pdfIntent.paperId === readRoutePaperId) {
      // 外部跳页 / 手动切换等更高优先级的意图已经占据本次入口
      readEntryPaperRef.current = readRoutePaperId
      return
    }
    if (readEntryPaperRef.current === readRoutePaperId && !remountRestoreRef.current) return
    if (currentPaperState.loading || currentPaperState.paperId !== readRoutePaperId) return
    if (!pdfEffective) {
      remountRestoreRef.current = false
      // 书架状态还没到时不能断定“不是解析中/失败”，等 activePaper 就绪再判定；
      // 否则可能先把入口记成 text，随后被迫切 PDF 时不再下发 open。
      if (shelfLoading && !activePaper) return
      // leftMode 可能比 reading-state 晚一个提交同步：此时先别把入口判成 text，
      // 等 leftMode 变成 pdf 后同一个 effect 会重新走 open 恢复。
      const modeHint =
        currentPaperState.readingState?.left_mode ?? loadCachedReadingPosition(readRoutePaperId)?.left_mode
      if (modeHint === 'pdf') return
      readEntryPaperRef.current = readRoutePaperId
      return
    }
    // 初次打开恢复的页码取“当前最新”的阅读位置：latestReadingRef（刚在别的视图记录）优先，
    // 其次后端 reading-state，最后本地缓存。模板切换重挂载时优先沿用重挂载前的当前页。
    const reported = currentPdfPageRef.current
    const baseline = getBaselineReadingPos(readRoutePaperId)
    const page =
      (remountRestoreRef.current && reported?.paperId === readRoutePaperId ? reported.page : null) ??
      baseline?.pdf?.page ??
      baseline?.anchor?.page ??
      null
    readEntryPaperRef.current = readRoutePaperId
    remountRestoreRef.current = false
    if (page && page > 0) issuePdfIntent(readRoutePaperId, page, 'open')
  }, [
    readRoutePaperId,
    readRouteBlockId,
    pdfIntent,
    currentPaperState.loading,
    currentPaperState.paperId,
    currentPaperState.readingState,
    pdfEffective,
    templateEpoch,
    shelfLoading,
    activePaper,
    getBaselineReadingPos,
    issuePdfIntent,
  ])

  // 块跳转（source=block）：URL ?b= 是用户导航意图；滚动产生的 replaceState 会先在
  // handleBlockChange 里登记 lastUrlBlockRef，因此不会形成「同步 URL → 再跳一次」的循环。
  // 失效 ?b=（块不存在 / 无页码 / 文档不可用）不能静默停在第 1 页，按保存页回退成 open。
  useEffect(() => {
    if (!readRoutePaperId || !readRouteBlockId) return
    if (!pdfEffective) return
    if (
      pendingCellJump &&
      pendingCellJump.paperId === readRoutePaperId &&
      pendingCellJump.blockId === readRouteBlockId
    ) {
      // 全景钻取已由 pendingCellJump 的单元格/块高亮机制处理
      blockIntentIssuedRef.current = `${readRoutePaperId}:${readRouteBlockId}`
      return
    }
    if (lastUrlBlockRef.current === readRouteBlockId) {
      // 该块已由精读页自身滚动/跳转处理并同步到地址栏，也视为本次入口的意图已落地
      blockIntentIssuedRef.current = `${readRoutePaperId}:${readRouteBlockId}`
      return
    }

    const block = paperDoc?.blocks.find((b) => b.block_id === readRouteBlockId)
    if (block?.page && block.page > 0) {
      lastUrlBlockRef.current = readRouteBlockId
      invalidBlockFallbackRef.current = null
      remountRestoreRef.current = false
      blockIntentIssuedRef.current = `${readRoutePaperId}:${readRouteBlockId}`
      issuePdfIntent(readRoutePaperId, block.page, 'block', readRouteBlockId)
      return
    }
    if (paperLoading && !paperDoc) return

    const fallbackKey = `${readRoutePaperId}:${readRouteBlockId}`
    if (invalidBlockFallbackRef.current === fallbackKey) return
    invalidBlockFallbackRef.current = fallbackKey
    lastUrlBlockRef.current = readRouteBlockId
    blockIntentIssuedRef.current = fallbackKey
    const reported = currentPdfPageRef.current
    const baseline = getBaselineReadingPos(readRoutePaperId)
    const page =
      (remountRestoreRef.current && reported?.paperId === readRoutePaperId ? reported.page : null) ??
      baseline?.pdf?.page ??
      baseline?.anchor?.page ??
      null
    remountRestoreRef.current = false
    if (page && page > 0) issuePdfIntent(readRoutePaperId, page, 'open')
  }, [
    readRoutePaperId,
    readRouteBlockId,
    pdfEffective,
    paperDoc,
    paperLoading,
    pendingCellJump,
    templateEpoch,
    getBaselineReadingPos,
    issuePdfIntent,
  ])

  const handleReadingPosition = useCallback(
    (pos: {
      blockId?: string | null
      page: number | null
      offset: number
      blockIndex?: number
      pdf?: { page: number; zoom: number } | null
      scrollY: number
    }) => {
      if (!activePaperId) return
      // 本次 read 入口的初次恢复判定完成前，先不要接受 PDF 位置上报：
      // 解析未就绪时 PdfViewer 可能先 publish page=1，不能让它覆盖待恢复的保存页。
      // ?b= 入口必须等该块的页码意图真正下发后才放行 PDF 上报：PDF 查看器可能先于
      // 论文 doc 就绪并 publish page=1，提前放行会把第 1 页写进缓存/后端并污染 fallback。
      const blockIntentKey =
        readRouteBlockId !== undefined ? `${activePaperId}:${readRouteBlockId}` : null
      const entryResolved =
        readEntryPaperRef.current === activePaperId ||
        Boolean(blockIntentKey && blockIntentIssuedRef.current === blockIntentKey)
      // 只门控 PDF 位置；文本模式上报与页码恢复无关，不能被入口判定误丢。
      if (!entryResolved && pos.pdf) return
      const prev = getBaselineReadingPos(activePaperId)
      const prevMax = prev?.max_block_index ?? 0
      const nextBlockId = pos.blockId !== undefined ? pos.blockId : (prev?.anchor?.block_id ?? null)
      scheduleReadingSync(activePaperId, {
        view: 'deepread',
        left_mode: leftMode,
        anchor: { block_id: nextBlockId, page: pos.page ?? prev?.anchor?.page ?? null, offset: pos.offset },
        pdf: pos.pdf !== undefined ? pos.pdf : (prev?.pdf ?? null),
        scrollY: pos.scrollY,
        max_block_index: Math.max(prevMax, pos.blockIndex ?? 0),
        client_ts: Date.now(),
      })
    },
    [activePaperId, leftMode, getBaselineReadingPos, readRouteBlockId, scheduleReadingSync],
  )

  const handleLeftModeChange = useCallback(
    (mode: 'text' | 'pdf') => {
      if (!activePaperId) {
        setLeftMode(mode)
        return
      }
      const prev = getBaselineReadingPos(activePaperId)
      if (mode === 'pdf') {
        // manual：用户主动切回 PDF 原版，保持当前页。优先用精读页实时上报的页，
        // 数据还没到时退回最近一次 reading-state / 本地缓存。
        const reported = currentPdfPageRef.current
        const page =
          reported && reported.paperId === activePaperId
            ? reported.page
            : (prev?.pdf?.page ?? prev?.anchor?.page ?? null)
        // ?b= 入口的 PDF 上报门控以“意图已下发”放行；manual 也是一次已下发的意图
        if (readRouteBlockId) blockIntentIssuedRef.current = `${activePaperId}:${readRouteBlockId}`
        if (page && page > 0) issuePdfIntent(activePaperId, page, 'manual')
      }
      setLeftMode(mode)
      scheduleReadingSync(activePaperId, {
        view: 'deepread',
        left_mode: mode,
        anchor: prev?.anchor ?? null,
        pdf: prev?.pdf ?? null,
        scrollY: prev?.scrollY ?? 0,
        max_block_index: prev?.max_block_index ?? 0,
        client_ts: Date.now(),
      })
    },
    [activePaperId, getBaselineReadingPos, issuePdfIntent, readRouteBlockId, scheduleReadingSync],
  )

  const handleChangePaperView = useCallback(
    (paperId: string, nextView: 'panorama' | 'read', blockId?: string) => {
      clearPdfIntent()
      const prev = getBaselineReadingPos(paperId)
      scheduleReadingSync(paperId, {
        view: nextView === 'panorama' ? 'panorama' : 'deepread',
        left_mode: prev?.left_mode ?? leftMode,
        anchor: prev?.anchor ?? null,
        pdf: prev?.pdf ?? null,
        scrollY: prev?.scrollY ?? 0,
        max_block_index: prev?.max_block_index ?? 0,
        client_ts: Date.now(),
      })
      navigate({
        name: 'reader',
        paperId,
        view: nextView,
        blockId: nextView === 'read' ? blockId : undefined,
      })
    },
    [clearPdfIntent, getBaselineReadingPos, leftMode, scheduleReadingSync],
  )

  const handleBackToShelf = useCallback(() => {
    clearPdfIntent()
    const latest = latestReadingRef.current
    if (latest && client.updateReadingState) {
      if (readingSyncTimerRef.current) window.clearTimeout(readingSyncTimerRef.current)
      void client
        .updateReadingState(latest.paperId, toReadingPatch(latest.pos))
        .then(() => refreshShelf())
        .catch(() => {})
    } else {
      void refreshShelf()
    }
    navigate({ name: 'library' })
  }, [clearPdfIntent, client, refreshShelf])

  // Cross-page jump (Panorama -> DeepRead): record panorama scrollY & show JumpBackToast
  const handlePanoramaDrillDown = useCallback(
    (blockId: string, originLabel: string, cellId?: string) => {
      if (!activePaperId) return
      setJumpStack((prev) => [
        ...prev.slice(-4),
        {
          view: 'panorama',
          paperId: activePaperId,
          scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
          label: originLabel,
        },
      ])
      setJumpToastVisible(true)
      jumpCounterRef.current += 1
      setPendingCellJump({ key: jumpCounterRef.current, paperId: activePaperId, blockId, cellId })
      navigate({ name: 'reader', paperId: activePaperId, view: 'read', blockId })
    },
    [activePaperId],
  )

  // In-page jump (DeepRead -> DeepRead): record previous block, leftMode, pixel scrollY & pdfPage & show JumpBackToast
  const handleDeepReadRecordJump = useCallback(
    (
      originLabel: string,
      originBlockId: string,
      originLeftMode: 'text' | 'pdf',
      originScrollY: number,
      originPdfPage?: number,
    ) => {
      if (!activePaperId) return
      setJumpStack((prev) => [
        ...prev.slice(-4),
        {
          view: 'read',
          paperId: activePaperId,
          blockId: originBlockId,
          leftMode: originLeftMode,
          scrollY: originScrollY,
          pdfPage: originPdfPage,
          label: originLabel,
        },
      ])
      setJumpToastVisible(true)
    },
    [activePaperId],
  )

  const handleJumpBack = useCallback(() => {
    const last = jumpStack[jumpStack.length - 1]
    if (!last) return
    setJumpStack((prev) => prev.slice(0, -1))
    setJumpToastVisible(false)
    setPendingCellJump(null)
    if (last.leftMode) setLeftMode(last.leftMode)
    navigate({
      name: 'reader',
      paperId: last.paperId,
      view: last.view,
      blockId: last.view === 'read' ? last.blockId : undefined,
    })
    if (last.view === 'panorama') {
      window.setTimeout(() => {
        if (typeof window.scrollTo === 'function') {
          window.scrollTo({ top: last.scrollY, behavior: 'auto' })
        }
      }, 40)
    } else {
      restoreCounterRef.current += 1
      setRestoreScroll({ key: restoreCounterRef.current, scrollY: last.scrollY, pdfPage: last.pdfPage })
    }
  }, [jumpStack])

  const handleDismissJumpToast = useCallback(() => {
    setJumpToastVisible(false)
  }, [])

  const handleBlockChange = useCallback(
    (blockId: string) => {
      if (route.name !== 'reader' || paperSubView !== 'read') return
      // 这是精读页自己滚动 / 跳转后同步到地址栏的块，不是新的 ?b= 导航意图
      lastUrlBlockRef.current = blockId
      const nextHash = routeHref({ name: 'reader', paperId: route.paperId, view: 'read', blockId })
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, '', nextHash)
      }
    },
    [route, paperSubView],
  )

  const handleRenamePaper = useCallback(
    async (paperId: string, nextTitle: string) => {
      if (!client.updatePaperMetadata) return
      const updated = await client.updatePaperMetadata(paperId, { title: nextTitle })
      setShelfPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      notify('已更新论文标题')
    },
    [client, notify],
  )

  const handleDeletePaper = useCallback(
    async (paperId: string) => {
      if (!client.deletePaper) return
      await client.deletePaper(paperId)
      setShelfPapers((prev) => prev.filter((p) => p.id !== paperId))
      notify('已从书架删除该论文')
    },
    [client, notify],
  )

  const handleExportPaper = useCallback(
    async (paperId: string) => {
      if (!client.exportPaper) return
      try {
        const res = await client.exportPaper(paperId, 'markdown')
        if (res.format === 'markdown') {
          const blob = new Blob([res.content], { type: 'text/markdown;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = res.filename
          document.body.appendChild(a)
          a.click()
          a.remove()
          URL.revokeObjectURL(url)
          notify(`已导出笔记：${res.filename}`)
        }
      } catch (err) {
        notify(`导出失败：${toApiError(err).message}`)
      }
    },
    [client, notify],
  )

  const retryParse = useMemo(
    () =>
      activePaper?.status === 'failed' && activePaper.task_id
        ? () => handleRetryImport(activePaper.task_id!, activePaper.id)
        : undefined,
    [activePaper, handleRetryImport],
  )

  const currentPaperTitle = activePaper?.metadata.title ?? paperDoc?.metadata.title ?? (activePaperId ?? '论文')
  const activeJumpLabel = jumpToastVisible && jumpStack.length > 0 ? jumpStack[jumpStack.length - 1].label : null
  const defaultCommandPaperId = activePaperId ?? shelfPapers[0]?.id
  const defaultCommandBlockId = activeBlockId ?? activePaper?.shelf.resume?.block_id ?? undefined

  return (
    <ThemeProvider>
      <ApiContext.Provider value={client}>
        <GuideConfigProvider client={guideClient}>
          <ProfileApiContext.Provider value={profileClient}>
            <QaContext.Provider value={qaClient}>
              <ChromeContext.Provider value={chrome}>
                <div className="flex min-h-full flex-col">
                  <PaperTextureOverlay />
                  <SplashCurtain replaySignal={splashReplay} />
                  <ConnectionBanner />
                  {route.name === 'library' && (
                    <TopBar
                      mode="bookshelf"
                      onAddPaper={() => setAddModalOpen(true)}
                      onOpenCommand={() => setCmdOpen(true)}
                      onOpenSettings={openSettings}
                      onReplaySplash={() => setSplashReplay((v) => v + 1)}
                    />
                  )}
                  {route.name === 'profile' && (
                    <TopBar
                      mode="profile"
                      onBack={handleBackToShelf}
                      onOpenCommand={() => setCmdOpen(true)}
                      onOpenSettings={openSettings}
                    />
                  )}
                  {route.name === 'reader' && (
                    <TopBar
                      mode="paper"
                      paperTitle={currentPaperTitle}
                      paperFullTitle={currentPaperTitle}
                      paperView={paperSubView}
                      onBack={handleBackToShelf}
                      onChangePaperView={(v) =>
                        handleChangePaperView(route.paperId, v, activeBlockId)
                      }
                      onOpenCommand={() => setCmdOpen(true)}
                      onOpenSettings={openSettings}
                    />
                  )}

                  <ErrorBoundary
                    resetKey={route.name === 'reader' ? `paper:${route.paperId}:${paperSubView}` : route.name}
                  >
                    {route.name === 'library' && (
                      <BookshelfPage
                        papers={shelfPapers}
                        loading={shelfLoading}
                        activeProfileName={activeProfileName}
                        addModalOpen={addModalOpen}
                        taskProgressByPaper={taskProgressByPaper}
                        taskErrorByPaper={taskErrorByPaper}
                        onCloseAddModal={() => setAddModalOpen(false)}
                        onOpenPanorama={handleOpenPanorama}
                        onOpenPdf={handleOpenPdf}
                        onOpenProfile={() => navigate({ name: 'profile' })}
                        onContinueLast={handleContinueLast}
                        onImportStarted={(paperId, taskId, autoOpen) => {
                          // §6.1「新导入」：文件落盘（接收成功）→ 精读页 PDF 首页可见；只有冷
                          perfStart('import-first-page', { detail: { cache: 'cold' } })
                          trackImportTask(paperId, taskId, autoOpen)
                          void refreshShelf()
                        }}
                        onRetryImport={handleRetryImport}
                        onRenamePaper={client.updatePaperMetadata ? handleRenamePaper : undefined}
                        onDeletePaper={client.deletePaper ? handleDeletePaper : undefined}
                        onExportPaper={client.exportPaper ? handleExportPaper : undefined}
                        onReplaySplash={() => setSplashReplay((v) => v + 1)}
                        onNotify={notify}
                      />
                    )}

                    {route.name === 'profile' && (
                      <div className="flex min-h-0 flex-1 flex-col">
                        <ProfilePage />
                      </div>
                    )}

                    {route.name === 'reader' && paperSubView === 'panorama' && (
                      <PanoramaPage
                        key={`pano:${route.paperId}:${templateEpoch}`}
                        paper={activePaper}
                        doc={paperDoc}
                        structure={structure}
                        cardsView={cardsView}
                        adaptivePlan={adaptivePlan}
                        egressPlan={egressPlan}
                        activeProfileName={activeProfileName}
                        loading={paperLoading}
                        error={paperError}
                        cardsError={cardsError}
                        settingsOpen={settingsOpen}
                        onRetryCard={handleRetryCard}
                        onRetryLoad={handleRetryLoad}
                        onRetryParse={retryParse}
                        onBackToShelf={handleBackToShelf}
                        onOpenSettings={openSettings}
                        onOpenProfile={() => navigate({ name: 'profile' })}
                        onOpenPdfPage={(page) => {
                          if (!page) return
                          setLeftMode('pdf')
                          // 外部跳页（全景裁图失败「在 PDF 中查看 p.N」）一次性意图；
                          // 本次 read 入口不再叠加初次打开恢复。
                          readEntryPaperRef.current = route.paperId
                          lastUrlBlockRef.current = null
                          issuePdfIntent(route.paperId, page, 'external')
                          navigate({ name: 'reader', paperId: route.paperId, view: 'read' })
                        }}
                        onOpenAdaptiveTab={(tabId) => {
                          setPendingAdaptiveTab({ paperId: route.paperId, tab: tabId })
                          navigate({ name: 'reader', paperId: route.paperId, view: 'read' })
                        }}
                        onDrillDown={handlePanoramaDrillDown}
                        onNotify={notify}
                      />
                    )}

                    {route.name === 'reader' && paperSubView === 'read' && (
                      <DeepReadPage
                        key={`read:${route.paperId}:${templateEpoch}`}
                        paperId={route.paperId}
                        paperTitle={currentPaperTitle}
                        paperStatus={activePaper?.status}
                        doc={paperDoc}
                        structure={structure}
                        cardsView={cardsView}
                        adaptivePlan={adaptivePlan}
                        adaptiveEnhancing={adaptiveEnhancing}
                        onEnhanceAdaptive={
                          client.enhancePaperAdaptive
                            ? () => {
                                const pid = route.paperId
                                setAdaptiveEnhancing(true)
                                void client
                                  .enhancePaperAdaptive!(pid)
                                  .then((updated) => {
                                    setPaperState((cur) =>
                                      cur.paperId === pid ? { ...cur, adaptivePlan: updated } : cur,
                                    )
                                    notify(
                                      updated.source === 'ai'
                                        ? `✨ 已由 AI 完成本篇视觉工作台定制（${updated.archetype.label}）`
                                        : '已刷新本篇自适应视图方案',
                                    )
                                  })
                                  .catch(() => {
                                    notify('AI 深度定制暂时不可用，已保持当前视图')
                                  })
                                  .finally(() => setAdaptiveEnhancing(false))
                              }
                            : undefined
                        }
                        initialAdaptiveTab={
                          pendingAdaptiveTab?.paperId === route.paperId ? pendingAdaptiveTab.tab : null
                        }
                        egressPlan={egressPlan}
                        loading={paperLoading}
                        error={paperError}
                        viewerReady={Boolean(activePaper?.viewer_ready)}
                        initialBlockId={
                          activeBlockId ??
                          (restoredAnchor.paperId === route.paperId ? restoredAnchor.blockId : undefined)
                        }
                        initialAnchorOffset={
                          restoredAnchor.paperId === route.paperId ? restoredAnchor.offset : 0
                        }
                        // 页码全部走 App 的一次性意图：open / block / manual / external。
                        pdfIntent={pdfIntent?.paperId === route.paperId ? pdfIntent : null}
                        pdfNavigationControlled
                        onPdfIntentConsumed={handlePdfIntentConsumed}
                        onPdfPageChange={handlePdfPageChange}
                        pendingJump={pendingCellJump?.paperId === route.paperId ? pendingCellJump : null}
                        restoreScroll={restoreScroll}
                        leftMode={leftMode}
                        onLeftModeChange={handleLeftModeChange}
                        onRetryCard={handleRetryCard}
                        onRetryLoad={handleRetryLoad}
                        onRetryParse={retryParse}
                        onBackToShelf={handleBackToShelf}
                        onOpenSettings={openSettings}
                        onNotify={notify}
                        onBlockChange={handleBlockChange}
                        onReadingPosition={handleReadingPosition}
                        onRecordJump={handleDeepReadRecordJump}
                        activeProfileName={activeProfileName}
                        activeProfileUsable={profileUsable}
                        activeProfileKey={profileKey}
                        qaHistoryOpen={qaHistoryOpen}
                        onQaHistoryOpenChange={setQaHistoryOpen}
                      />
                    )}
                  </ErrorBoundary>
                </div>

                <SettingsDrawer
                  open={settingsOpen}
                  onClose={closeSettings}
                  apiMode={onChangeApiMode ? apiMode : undefined}
                  onChangeApiMode={onChangeApiMode}
                  demoState={client.kind === 'mock' ? demoState : undefined}
                  onDemoStateChange={client.kind === 'mock' ? handleDemoStateChange : undefined}
                  onOpenProfile={() => navigate({ name: 'profile' })}
                  activeProfileName={activeProfileName}
                  paperId={activePaperId}
                  onTemplateChanged={() => {
                    // 模板影响依赖模板的卡片缓存键：父级重新拉取 doc / structure / cards / egress
                    templateReloadRef.current = true
                    setReloadTick((t) => t + 1)
                  }}
                />

                <CommandPalette
                  open={cmdOpen}
                  onClose={() => setCmdOpen(false)}
                  paperId={defaultCommandPaperId}
                  defaultBlockId={defaultCommandBlockId}
                  structure={activePaperId ? structure : null}
                  isMockMode={client.kind === 'mock'}
                  onNavigateBookshelf={handleBackToShelf}
                  onNavigatePanorama={handleOpenPanorama}
                  onNavigateDeepRead={handleOpenDeepRead}
                  onNavigateProfile={() => navigate({ name: 'profile' })}
                  onOpenSettings={openSettings}
                  onOpenPerfPanel={PERF_PANEL_ENABLED ? () => setPerfOpen(true) : undefined}
                  onOpenQaHistory={
                    activePaperId
                      ? () => {
                          if (paperSubView !== 'read') {
                            navigate({ name: 'reader', paperId: activePaperId, view: 'read', blockId: activeBlockId })
                          }
                          setQaHistoryOpen(true)
                        }
                      : undefined
                  }
                  onDemoStateChange={client.kind === 'mock' ? handleDemoStateChange : undefined}
                />

                {PERF_PANEL_ENABLED && <PerfPanel open={perfOpen} onClose={() => setPerfOpen(false)} />}

                <JumpBackToast
                  label={activeJumpLabel}
                  onJumpBack={handleJumpBack}
                  onDismiss={handleDismissJumpToast}
                />

                <Toast message={toast} />
              </ChromeContext.Provider>
            </QaContext.Provider>
          </ProfileApiContext.Provider>
        </GuideConfigProvider>
      </ApiContext.Provider>
    </ThemeProvider>
  )
}
