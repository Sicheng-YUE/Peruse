import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isAbortError, toApiError } from '../api/errors'
import type { ApiClient, ApiError, EgressTarget } from '../api/types'
import type {
  BlueprintContent,
  CardEvent,
  CardKey,
  CardState,
  CardsAccepted,
  CardsView,
  ClaimsContent,
  EgressPlan,
  HotspotsContent,
  RelevanceContent,
  Structure,
} from '../api/v02Types'
import { useGuideConfig } from '../guide/context'
import type { Settings } from '../guide/types'
import { perfEndAfterPaint, perfIsPending, perfStart } from '../lib/perf'

export interface EffectiveCardsChoice {
  provider: string
  variant: string
  model: string
  fromUseOverride: boolean
}

/**
 * 解析当前生效的 cards 模型选择（api-v02 §3.5）：
 * 优先取 models_by_use.cards，否则回退全局默认。
 */
export function effectiveCardsChoice(settings: Settings | null | undefined): EffectiveCardsChoice | null {
  if (!settings) return null
  const override = settings.models_by_use?.cards ?? null
  if (override) {
    return {
      provider: override.provider,
      variant: override.variant,
      model: override.model,
      fromUseOverride: true,
    }
  }
  return {
    provider: settings.provider,
    variant: settings.variant,
    model: settings.model,
    fromUseOverride: false,
  }
}

function cardsChoiceSignature(settings: Settings | null | undefined): string | null {
  const c = effectiveCardsChoice(settings)
  if (!c) return null
  return `${c.provider}:${c.variant}:${c.model}`
}

function isCardsAccepted(res: CardsAccepted | CardsView): res is CardsAccepted {
  return 'task_id' in res && Array.isArray(res.cards)
}

interface PendingSubmit {
  cards?: CardKey[]
  regenerate?: boolean
  provider?: string
  variant?: string
  model?: string
  thinking?: boolean
}

export interface PanoramaLiveState {
  cardsView: CardsView | null
  egressPlan: EgressPlan | null
  consentPlan: EgressPlan | null
  consentError: string | null
  cardsError: ApiError | null
  perspective: 'profile' | 'generic'
  streamPreviews: Partial<Record<CardKey, Record<string, unknown>>>
  slowCards: Partial<Record<CardKey, number>>
  activeTaskIds: Partial<Record<CardKey, string>>
  consentOpen: boolean
  consentBusy: boolean
  setConsentOpen: (open: boolean) => void
  setPerspective: (next: 'profile' | 'generic') => void
  triggerGenerateAll: (regenerate?: boolean) => Promise<void>
  retryCard: (cardKey: CardKey, override?: { provider?: string; variant?: string; model?: string; thinking?: boolean }) => Promise<void>
  beginSwitchModelRetry: (cardKey: CardKey) => void
  cancelCard: (cardKey: CardKey) => Promise<void>
  confirmEgressAndGenerate: () => Promise<void>
  retryFetchConsentPlan: () => Promise<void>
  /** Merged content (final ready/stale/failed result or live SSE stream preview) */
  getBlueprint: () => Partial<BlueprintContent> | undefined
  getClaims: () => Partial<ClaimsContent> | undefined
  getHotspots: (figureId: string | null) => Partial<HotspotsContent> | undefined
  getRelevance: () => Partial<RelevanceContent> | undefined
  /** Whether the user still needs to acknowledge egress before generating */
  needsEgressConsent: boolean
  /** Whether model provider is unconfigured (degraded mode: figure + heatbar still work) */
  isModelUnconfigured: boolean
}

export interface UsePanoramaDataOptions {
  client: ApiClient | null
  paperId: string | null
  structure: Structure | null
  initialCardsView: CardsView | null
  initialEgressPlan: EgressPlan | null
  initialCardsError: ApiError | null
  settingsOpen?: boolean
  onOpenSettings?: () => void
  onNotify: (msg: string) => void
  onFallbackRetry?: () => void
}

function defaultPanoramaCardKeys(structure: Structure | null, perspective: 'profile' | 'generic'): CardKey[] {
  const keys: CardKey[] = ['blueprint', 'claims']
  const heroId = structure?.hero_figure_id ?? structure?.figures[0]?.figure_id ?? null
  if (heroId) keys.push(`hotspots:${heroId}`)
  if (perspective === 'profile') keys.push('relevance')
  return keys
}

/**
 * 默认批次的 source 卡（relevance 不计）。用于判断「source 全部就绪」后是否应自动生成画像相关度。
 * 与后端 `_default_cards` 对齐：blueprint / claims / 封面图热区 / modules / symbols。
 */
function defaultSourceCardKeys(structure: Structure | null): CardKey[] {
  const keys: CardKey[] = ['blueprint', 'claims']
  const heroId = structure?.hero_figure_id ?? structure?.figures[0]?.figure_id ?? null
  if (heroId) keys.push(`hotspots:${heroId}`)
  keys.push('modules', 'symbols')
  return keys
}

// card_chunk 的 section 是内容顶层字段名；这些字段在最终内容里必须是数组。
const STREAM_ARRAY_SECTIONS: Record<string, readonly string[]> = {
  claims: ['claims'],
  hotspots: ['modules'],
  modules: ['nodes', 'edges'],
  symbols: ['symbols'],
  relevance: ['units'],
}

// 这些顶层字段必须是对象；blueprint 的 hero_figure_id 单独按 string|null 处理。
const STREAM_OBJECT_SECTIONS: Record<string, readonly string[]> = {
  blueprint: ['tldr', 'problem', 'method', 'result', 'limitation'],
  relevance: ['summary'],
}

export type StreamPreviewNormalization =
  | { ok: true; value: unknown }
  | { ok: false }

// relevance 自动提交的去重状态必须跨 PanoramaPage 挂载存活：read↔panorama 重挂载会新建 hook，
// 局部 ref 会在失败/取消后丢失并再次自动 POST（产生多余真实模型调用）。按论文+文档版本+画像版本
// 记在 sessionStorage（同一浏览器会话内有效），一旦自动尝试过就不再自动重试；
// 用户显式 retryCard 仍会直接提交，profile/doc 变化则使用新键。
const AUTO_RELEVANCE_ATTEMPT_PREFIX = 'peruse:auto-relevance-attempt:'

function autoRelevanceAttemptKey(paperId: string, docVersion: string, profileKey: string | null): string {
  return `${AUTO_RELEVANCE_ATTEMPT_PREFIX}${paperId}:${docVersion}:${profileKey ?? 'none'}`
}

function hasAutoRelevanceAttempt(key: string): boolean {
  try {
    return sessionStorage.getItem(key) !== null
  } catch {
    return false
  }
}

function markAutoRelevanceAttempt(key: string): void {
  try {
    sessionStorage.setItem(key, '1')
  } catch {
    // sessionStorage 不可用时不阻塞生成；仅退化为本挂载内的微任务去重。
  }
}

/**
 * 真实模型的 card_chunk 可能是半截 JSON 或后端把数组包在同名字段里
 * （如 section=units 的 value 是 `{units: [...]}`），渲染器不能假定字段已是完整数组。
 * 这里只放行与最终内容形状一致的预览；非法/不完整形状直接丢弃，避免把中间态写进卡片内容后崩溃。
 */
export function normalizeStreamPreview(cardKey: CardKey, section: string, value: unknown): StreamPreviewNormalization {
  const base = cardKey.split(':')[0]
  const arraySections = STREAM_ARRAY_SECTIONS[base] ?? []
  if (arraySections.includes(section)) {
    if (Array.isArray(value)) return { ok: true, value }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const wrapped = (value as Record<string, unknown>)[section]
      if (Array.isArray(wrapped)) return { ok: true, value: wrapped }
    }
    return { ok: false }
  }

  if (base === 'blueprint' && section === 'hero_figure_id') {
    return typeof value === 'string' || value === null ? { ok: true, value } : { ok: false }
  }

  const objectSections = STREAM_OBJECT_SECTIONS[base] ?? []
  if (objectSections.includes(section)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (section === 'limitation') {
        const items = (value as Record<string, unknown>).items
        if (items !== undefined && !Array.isArray(items)) return { ok: false }
      }
      return { ok: true, value }
    }
    return { ok: false }
  }

  return { ok: false }
}

export function usePanoramaData({
  client,
  paperId,
  structure,
  initialCardsView,
  initialEgressPlan,
  initialCardsError,
  settingsOpen = false,
  onOpenSettings,
  onNotify,
  onFallbackRetry,
}: UsePanoramaDataOptions): PanoramaLiveState {
  const guideConfig = useGuideConfig()
  const [cardsViewOverride, setCardsViewOverride] = useState<CardsView | null | undefined>(undefined)
  const [egressOverride, setEgressOverride] = useState<EgressPlan | null | undefined>(undefined)
  const [consentPlanOverride, setConsentPlanOverride] = useState<EgressPlan | null | undefined>(undefined)
  const [consentError, setConsentError] = useState<string | null>(null)
  const [cardsErrorOverride, setCardsErrorOverride] = useState<ApiError | null | undefined>(undefined)
  const [perspectiveOverride, setPerspectiveOverride] = useState<'profile' | 'generic' | undefined>(undefined)
  const [streamPreviews, setStreamPreviews] = useState<Partial<Record<CardKey, Record<string, unknown>>>>({})
  const [slowCards, setSlowCards] = useState<Partial<Record<CardKey, number>>>({})
  const [activeTaskIds, setActiveTaskIds] = useState<Partial<Record<CardKey, string>>>({})
  const [consentOpen, setConsentOpen] = useState(false)
  const [consentBusy, setConsentBusy] = useState(false)

  // Reset local overrides during render when parent props or paperId change (React 19 pattern)
  const [prevSyncKey, setPrevSyncKey] = useState({
    paperId,
    initialCardsView,
    initialEgressPlan,
    initialCardsError,
  })
  if (
    prevSyncKey.paperId !== paperId ||
    prevSyncKey.initialCardsView !== initialCardsView ||
    prevSyncKey.initialEgressPlan !== initialEgressPlan ||
    prevSyncKey.initialCardsError !== initialCardsError
  ) {
    const paperChanged = prevSyncKey.paperId !== paperId
    setPrevSyncKey({ paperId, initialCardsView, initialEgressPlan, initialCardsError })
    if (prevSyncKey.initialCardsView !== initialCardsView || paperChanged) {
      setCardsViewOverride(undefined)
      setPerspectiveOverride(undefined)
    }
    if (prevSyncKey.initialEgressPlan !== initialEgressPlan || paperChanged) {
      setEgressOverride(undefined)
    }
    if (prevSyncKey.initialCardsError !== initialCardsError || paperChanged) {
      setCardsErrorOverride(undefined)
    }
    if (paperChanged) {
      setStreamPreviews({})
      setSlowCards({})
      setActiveTaskIds({})
      setConsentOpen(false)
      setConsentPlanOverride(undefined)
      setConsentError(null)
    }
  }

  const cardsView = cardsViewOverride !== undefined ? cardsViewOverride : initialCardsView
  const egressPlan = egressOverride !== undefined ? egressOverride : initialEgressPlan
  const consentPlan = consentPlanOverride !== undefined ? consentPlanOverride : egressPlan
  const cardsError = cardsErrorOverride !== undefined ? cardsErrorOverride : initialCardsError
  const perspective = perspectiveOverride ?? cardsView?.perspective ?? 'profile'

  const setCardsView = useCallback(
    (next: CardsView | null | ((prev: CardsView | null) => CardsView | null)) => {
      if (typeof next === 'function') {
        setCardsViewOverride((prev) => next(prev !== undefined ? prev : initialCardsView))
      } else {
        setCardsViewOverride(next)
      }
    },
    [initialCardsView],
  )
  const setEgressPlan = useCallback(
    (next: EgressPlan | null | ((prev: EgressPlan | null) => EgressPlan | null)) => {
      if (typeof next === 'function') {
        setEgressOverride((prev) => next(prev !== undefined ? prev : initialEgressPlan))
      } else {
        setEgressOverride(next)
      }
    },
    [initialEgressPlan],
  )
  const setCardsError = useCallback((next: ApiError | null) => {
    setCardsErrorOverride(next)
  }, [])

  const unsubsRef = useRef<Map<string, () => void>>(new Map())
  const measuredBatchRef = useRef<CardKey[]>([])
  const autoSubmittedRef = useRef<string | null>(null)
  const pendingActionRef = useRef<PendingSubmit | null>(null)
  const pendingSwitchRetryRef = useRef<{ cardKey: CardKey; baseline: string | null } | null>(null)
  const prevSettingsOpenRef = useRef<boolean>(settingsOpen)

  const cleanupSubscriptions = useCallback(() => {
    for (const unsub of unsubsRef.current.values()) unsub()
    unsubsRef.current.clear()
  }, [])

  // Cleanup SSE subscriptions & refs when paper changes
  useEffect(() => {
    cleanupSubscriptions()
    autoSubmittedRef.current = null
    pendingActionRef.current = null
    pendingSwitchRetryRef.current = null
    return cleanupSubscriptions
  }, [paperId, cleanupSubscriptions])

  const refreshCards = useCallback(
    async (persp?: 'profile' | 'generic') => {
      if (!client?.getPaperCards || !paperId) return null
      try {
        const next = await client.getPaperCards(paperId, { perspective: persp ?? perspective })
        setCardsView(next)
        setCardsError(null)
        return next
      } catch (err) {
        if (isAbortError(err)) return null
        const apiErr = toApiError(err)
        setCardsError(apiErr)
        return null
      }
    },
    [client, paperId, perspective, setCardsError, setCardsView],
  )

  const refreshEgress = useCallback(
    async (target?: EgressTarget): Promise<{ plan: EgressPlan | null; error: ApiError | null }> => {
      if (!client?.getEgressPlan || !paperId) return { plan: null, error: null }
      try {
        const next = await client.getEgressPlan(paperId, 'cards', undefined, target)
        // 仅默认目标的计划才写入页面级 egressPlan；换模型的待发送计划只用于确认弹层。
        if (!target?.provider) setEgressPlan(next)
        return { plan: next, error: null }
      } catch (err) {
        if (isAbortError(err)) return { plan: null, error: null }
        return { plan: null, error: toApiError(err) }
      }
    },
    [client, paperId, setEgressPlan],
  )

  /**
   * 为「实际待发送」的 provider/variant/model 取得匹配的发送计划（GET /egress 带目标参数）：
   * - 目标 = 本次提交的显式 override，否则为当前生效的 cards 模型
   * - 返回计划的目的地与目标不一致时视为错误，绝不拿旧目的地让用户确认
   * - 拉取失败（404 等）或计划为空时给出可重试的错误态，绝不静默失败
   */
  const prepareConsentPlan = useCallback(
    async (target?: EgressTarget) => {
      setConsentBusy(true)
      setConsentError(null)
      try {
        const explicit = target?.provider && target?.variant ? target : undefined
        const effective = explicit ?? effectiveCardsChoice(guideConfig?.settings)
        const { plan, error } = await refreshEgress(explicit)
        if (plan && plan.destination) {
          if (
            effective &&
            (plan.destination.provider !== effective.provider || plan.destination.variant !== effective.variant)
          ) {
            setConsentPlanOverride(null)
            setConsentError(
              `发送计划指向 ${plan.destination.provider}:${plan.destination.variant}，与待发送模型 ${effective.provider}:${effective.variant} 不一致，请重试拉取计划。`,
            )
          } else {
            setConsentPlanOverride(plan)
          }
        } else if (error) {
          setConsentPlanOverride(null)
          setConsentError(`无法获取发送计划（${error.message}），请重试拉取计划。`)
        } else {
          setConsentPlanOverride(null)
          setConsentError('当前未返回可用的模型发送计划，请重试拉取或检查模型配置。')
        }
      } finally {
        setConsentBusy(false)
      }
    },
    [refreshEgress, guideConfig?.settings],
  )

  const patchCardState = useCallback(
    (cardKey: CardKey, updater: (prev: CardState<unknown>) => CardState<unknown>) => {
      setCardsView((prev) => {
        if (!prev) return prev
        const current: CardState<unknown> = prev.cards[cardKey] ?? {
          key: cardKey,
          state: 'missing',
          task_id: null,
          error: null,
          result: null,
        }
        return {
          ...prev,
          cards: {
            ...prev.cards,
            [cardKey]: updater(current),
          },
        }
      })
    },
    [setCardsView],
  )

  const subscribeTask = useCallback(
    (taskId: string, cards: CardKey[]) => {
      if (!client?.subscribePaperCards || !paperId) return
      if (unsubsRef.current.has(taskId)) return

      setActiveTaskIds((prev) => {
        const next = { ...prev }
        for (const c of cards) next[c] = taskId
        return next
      })

      const unsub = client.subscribePaperCards(paperId, taskId, {
        onEvent: (ev: CardEvent) => {
          if (ev.type === 'card_started') {
            const card = ev.data.card
            setSlowCards((prev) => {
              if (!(card in prev)) return prev
              const next = { ...prev }
              delete next[card]
              return next
            })
            patchCardState(card, (prev) => ({ ...prev, state: 'running', task_id: taskId, error: null }))
          } else if (ev.type === 'card_chunk') {
            perfEndAfterPaint('first-card-field', { cache: 'cold' })
            const { card, section, value } = ev.data
            const preview = normalizeStreamPreview(card, section, value)
            if (preview.ok) {
              setStreamPreviews((prev) => ({
                ...prev,
                [card]: {
                  ...(prev[card] ?? {}),
                  [section]: preview.value,
                },
              }))
            }
            patchCardState(card, (prev) => ({ ...prev, state: 'running', task_id: taskId }))
          } else if (ev.type === 'card_slow') {
            setSlowCards((prev) => ({ ...prev, [ev.data.card]: ev.data.elapsed_ms }))
          } else if (ev.type === 'card_done') {
            perfEndAfterPaint('first-card-field', { cache: 'cold' })
            const card = ev.data.card
            setSlowCards((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            setStreamPreviews((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            setActiveTaskIds((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            void refreshCards()
          } else if (ev.type === 'card_error') {
            const { card, error } = ev.data
            setSlowCards((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            setStreamPreviews((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            setActiveTaskIds((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            // Single card failure affects ONLY this card; preserve previous result if any.
            patchCardState(card, (prev) => ({
              ...prev,
              state: 'failed',
              task_id: null,
              error,
            }))
          } else if (ev.type === 'done') {
            unsubsRef.current.delete(taskId)
            setActiveTaskIds((prev) => {
              const next = { ...prev }
              for (const k of Object.keys(next) as CardKey[]) {
                if (next[k] === taskId) delete next[k]
              }
              return next
            })
            void refreshCards()
          } else if (ev.type === 'error') {
            unsubsRef.current.delete(taskId)
            onNotify(`卡片批任务失败：${ev.data.error.message}`)
            void refreshCards()
          }
        },
        onStreamClosed: () => {
          unsubsRef.current.delete(taskId)
          void refreshCards()
        },
        onError: (err) => {
          unsubsRef.current.delete(taskId)
          onNotify(`卡片事件流中断：${err.message}`)
          void refreshCards()
        },
      })

      unsubsRef.current.set(taskId, unsub)
    },
    [client, paperId, onNotify, patchCardState, refreshCards],
  )

  // Attach to any already running/queued card tasks present in initial CardsView
  useEffect(() => {
    if (!cardsView || !client?.subscribePaperCards || !paperId) return
    const taskMap = new Map<string, CardKey[]>()
    for (const [k, st] of Object.entries(cardsView.cards)) {
      if (!st) continue
      if ((st.state === 'queued' || st.state === 'running') && st.task_id) {
        const list = taskMap.get(st.task_id) ?? []
        list.push(k as CardKey)
        taskMap.set(st.task_id, list)
      }
    }
    for (const [tid, list] of taskMap.entries()) {
      subscribeTask(tid, list)
    }
  }, [cardsView, client, paperId, subscribeTask])

  const submitCards = useCallback(
    async (opts: PendingSubmit & { quiet?: boolean }): Promise<boolean> => {
      if (!client?.createPaperCards || !paperId) {
        onFallbackRetry?.()
        return false
      }
      try {
        const req: {
          cards?: CardKey[]
          perspective: 'profile' | 'generic'
          regenerate?: boolean
          provider?: string
          variant?: string
          model?: string
          thinking?: boolean
        } = {
          perspective,
        }
        if (opts.cards) req.cards = opts.cards
        if (opts.regenerate !== undefined) req.regenerate = opts.regenerate
        if (opts.provider !== undefined) req.provider = opts.provider
        if (opts.variant !== undefined) req.variant = opts.variant
        if (opts.model !== undefined) req.model = opts.model
        if (opts.thinking !== undefined) req.thinking = opts.thinking

        // §6.1「首张 AI 卡片 / 全部 source 卡片」：只量默认批次，起点是提交（用户确认发送的等待不计入：确认后才走到这里）
        const measured = !opts.cards
        if (measured) {
          perfStart('first-card-field')
          perfStart('all-source-cards')
        }
        const res = await client.createPaperCards(paperId, req)
        if (isCardsAccepted(res)) {
          // 「全部 source 卡片」按本批实际提交的卡片（relevance 不计）判定
          if (measured) measuredBatchRef.current = res.cards.filter((k) => k !== 'relevance')
          for (const key of res.cards) {
            patchCardState(key, (prev) => ({
              ...prev,
              state: 'queued',
              task_id: res.task_id,
              error: null,
            }))
          }
          subscribeTask(res.task_id, res.cards)
          if (!opts.quiet) {
            onNotify(opts.cards?.length === 1 ? '已提交该卡片重新生成' : '已开始生成全景卡片')
          }
        } else {
          // 全部命中缓存：200 CardsView，直接可见
          if (measured) {
            perfEndAfterPaint('first-card-field', { cache: 'warm' })
            perfEndAfterPaint('all-source-cards', { cache: 'warm' })
          }
          setCardsView(res)
          setCardsError(null)
          if (!opts.quiet) {
            onNotify('已重新加载该卡片')
          }
        }
        return true
      } catch (err) {
        const apiErr = toApiError(err)
        if (apiErr.code === 'EGRESS_NOT_ACKNOWLEDGED') {
          pendingActionRef.current = {
            cards: opts.cards,
            regenerate: opts.regenerate,
            provider: opts.provider,
            variant: opts.variant,
            model: opts.model,
            thinking: opts.thinking,
          }
          setConsentOpen(true)
          void prepareConsentPlan({
            provider: opts.provider,
            variant: opts.variant,
            model: opts.model,
          })
          return false
        }
        if (apiErr.code === 'PROVIDER_NOT_CONFIGURED') {
          setCardsError(apiErr)
          if (!opts.quiet) onNotify('尚未配置模型服务，请先前往设置。')
          return false
        }
        if (opts.cards && opts.cards.length === 1) {
          patchCardState(opts.cards[0], (prev) => ({
            ...prev,
            state: 'failed',
            error: apiErr,
          }))
        } else {
          setCardsError(apiErr)
        }
        onNotify(`重试失败：${apiErr.message}`)
        return false
      }
    },
    [
      client,
      paperId,
      perspective,
      patchCardState,
      subscribeTask,
      onNotify,
      onFallbackRetry,
      setCardsError,
      setCardsView,
      prepareConsentPlan,
    ],
  )

  // Auto-generate default batch when structure & cardsView are ready and auto_generate is true (spec §4.1).
  // Mark autoSubmittedRef ONLY when actually invoking submitCards (after microtask survives StrictMode cleanup),
  // and roll back if submission does not succeed.
  useEffect(() => {
    if (!paperId || !structure || !cardsView || !client?.createPaperCards) return
    if (!cardsView.auto_generate) return
    const runKey = `${paperId}:${cardsView.doc_version}:${cardsView.perspective}`
    if (autoSubmittedRef.current === runKey) return

    const needed = defaultPanoramaCardKeys(structure, cardsView.perspective).filter((key) => {
      const st = cardsView.cards[key]
      if (!st) return true
      return st.state === 'missing' || st.state === 'stale'
    })
    const anyRunning = Object.values(cardsView.cards).some(
      (st) => st && (st.state === 'queued' || st.state === 'running'),
    )
    if (needed.length > 0 && !anyRunning) {
      let cancelled = false
      void Promise.resolve().then(async () => {
        if (cancelled || autoSubmittedRef.current === runKey) return
        autoSubmittedRef.current = runKey
        const ok = await submitCards({ quiet: true })
        if (!ok && autoSubmittedRef.current === runKey) {
          autoSubmittedRef.current = null
        }
      })
      return () => {
        cancelled = true
      }
    }
  }, [paperId, structure, cardsView, client, submitCards])

  // 默认批次的 source 卡片全部 ready：结束「全部 source 卡片」打点（relevance 不计，见规格 §6.1）
  useEffect(() => {
    if (!cardsView || !perfIsPending('all-source-cards')) return
    const keys = measuredBatchRef.current
    if (keys.length > 0 && keys.every((k) => cardsView.cards[k]?.state === 'ready')) {
      return perfEndAfterPaint('all-source-cards', { cache: 'cold' })
    }
  }, [cardsView])

  /**
   * 画像相关度自动生成（真实模型验收 §6.2）：
   * 后端 GET /cards 在「有画像但尚未生成 relevance」时会即时返回纯计算的 generic（state=ready、model=null），
   * 因此不能只靠「missing/stale」判断是否需要提交。当 perspective=profile、默认批次 source 卡全部 ready、
   * 且 relevance 仍是纯计算结果时，自动 POST 一次 relevance（与手工补偿的 cards:["relevance"] 等价）。
   * 去重状态存 sessionStorage（按 paperId:doc_version:profile_key）：失败/取消或重挂载后都不再自动重试，
   * 用户仍可走显式 retryCard；修复验收复审指出的“跨重挂载/refresh 重复真实调用”。
   */
  useEffect(() => {
    if (!cardsView) return
    if (!paperId || !structure || !client?.createPaperCards) return
    if (!cardsView.auto_generate || cardsView.perspective !== 'profile') return

    const allSourceReady = defaultSourceCardKeys(structure).every(
      (key) => cardsView.cards[key]?.state === 'ready',
    )
    if (!allSourceReady) return

    const relevance = cardsView.cards.relevance
    if (!relevance || relevance.state !== 'ready') return
    if (relevance.result?.model) return
    const content = relevance.result?.content as Partial<RelevanceContent> | undefined
    if (content?.basis === 'profile') return

    const runKey = autoRelevanceAttemptKey(
      paperId,
      cardsView.doc_version,
      relevance.result?.profile_key ?? null,
    )
    // 本会话已经自动尝试过（无论成功/失败/取消）：不再自动提交；显式 retryCard 不经过此 effect。
    if (hasAutoRelevanceAttempt(runKey)) return

    let cancelled = false
    void Promise.resolve().then(async () => {
      if (cancelled || hasAutoRelevanceAttempt(runKey)) return
      markAutoRelevanceAttempt(runKey)
      await submitCards({ cards: ['relevance'], quiet: true })
    })
    return () => {
      cancelled = true
    }
  }, [paperId, structure, cardsView, client, submitCards])

  const beginSwitchModelRetry = useCallback(
    (cardKey: CardKey) => {
      pendingSwitchRetryRef.current = {
        cardKey,
        baseline: cardsChoiceSignature(guideConfig?.settings),
      }
      onOpenSettings?.()
    },
    [guideConfig?.settings, onOpenSettings],
  )

  // When effective cards model changes after clicking "换模型重试", automatically resubmit ONLY that card.
  // Consume pendingSwitchRetryRef INSIDE the microtask so effect cleanup never drops a pending retry (建议改 #2).
  // Do NOT pass global default as explicit override: preserve backend models_by_use.cards selection semantics (必须改 #3).
  useEffect(() => {
    const pending = pendingSwitchRetryRef.current
    const currentSettings = guideConfig?.settings
    if (!pending || !currentSettings) return
    const currentSig = cardsChoiceSignature(currentSettings)
    if (currentSig !== pending.baseline) {
      let cancelled = false
      void Promise.resolve().then(() => {
        if (cancelled || pendingSwitchRetryRef.current !== pending) return
        pendingSwitchRetryRef.current = null
        void submitCards({
          cards: [pending.cardKey],
          regenerate: true,
        })
      })
      return () => {
        cancelled = true
      }
    }
  }, [guideConfig?.settings, submitCards])

  // If user closes settings drawer without changing the effective cards model, clear pending retry without submitting.
  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current
    prevSettingsOpenRef.current = settingsOpen
    if (wasOpen && !settingsOpen && pendingSwitchRetryRef.current) {
      pendingSwitchRetryRef.current = null
    }
  }, [settingsOpen])

  const triggerGenerateAll = useCallback(
    async (regenerate = false) => {
      await submitCards({ regenerate })
    },
    [submitCards],
  )

  const retryCard = useCallback(
    async (
      cardKey: CardKey,
      override?: { provider?: string; variant?: string; model?: string; thinking?: boolean },
    ) => {
      await submitCards({
        cards: [cardKey],
        regenerate: true,
        provider: override?.provider,
        variant: override?.variant,
        model: override?.model,
        thinking: override?.thinking,
      })
    },
    [submitCards],
  )

  const cancelCard = useCallback(
    async (cardKey: CardKey) => {
      const taskId = activeTaskIds[cardKey] ?? cardsView?.cards[cardKey]?.task_id
      if (!taskId || !client?.cancelCardTask) return
      try {
        await client.cancelCardTask(taskId, cardKey)
        setSlowCards((prev) => {
          const next = { ...prev }
          delete next[cardKey]
          return next
        })
        patchCardState(cardKey, (prev) => ({
          ...prev,
          state: 'failed',
          task_id: null,
          error: { code: 'CARD_CANCELLED', message: '已取消该卡片生成', retryable: true },
        }))
        onNotify('已取消该卡片生成')
      } catch (err) {
        onNotify(`取消失败：${toApiError(err).message}`)
      }
    },
    [activeTaskIds, cardsView, client, patchCardState, onNotify],
  )

  const retryFetchConsentPlan = useCallback(async () => {
    const pending = pendingActionRef.current
    await prepareConsentPlan(
      pending ? { provider: pending.provider, variant: pending.variant, model: pending.model } : undefined,
    )
  }, [prepareConsentPlan])

  const confirmEgressAndGenerate = useCallback(async () => {
    const activePlan = consentPlan
    if (!activePlan?.destination) {
      setConsentError('缺少发送目的地信息，请先重试拉取发送计划。')
      return
    }
    const variant = activePlan.destination.variant?.trim()
    if (!variant) {
      setConsentError('模型服务缺少区域/变体标识（variant），无法完成确认。')
      onNotify('确认发送失败：模型服务缺少区域/变体标识（variant）。')
      return
    }
    setConsentBusy(true)
    setConsentError(null)
    try {
      if (client?.acknowledgeEgress) {
        const hasAlso = Boolean(activePlan.also && activePlan.also.length > 0)
        const primaryHasProfile =
          activePlan.sends.some((s) => s.what === 'profile_summary') || (!hasAlso && perspective === 'profile')
        const primaryScopes: ('paper' | 'profile')[] = primaryHasProfile ? ['paper', 'profile'] : ['paper']
        await client.acknowledgeEgress({ provider: activePlan.destination.provider, variant, scopes: primaryScopes })

        for (const entry of activePlan.also ?? []) {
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
      }
      setConsentOpen(false)
      setConsentPlanOverride(undefined)
      setEgressPlan((prev) =>
        prev &&
        prev.destination &&
        prev.destination.provider === activePlan.destination!.provider &&
        prev.destination.variant === variant
          ? {
              ...prev,
              acknowledged: true,
              ...(prev.also ? { also: prev.also.map((e) => ({ ...e, acknowledged: true })) } : {}),
            }
          : prev,
      )

      // Mark runKey before submitting so auto_generate effect cannot fire a concurrent duplicate batch (建议改 #1).
      if (paperId && cardsView) {
        autoSubmittedRef.current = `${paperId}:${cardsView.doc_version}:${cardsView.perspective}`
      }
      const pending = pendingActionRef.current
      pendingActionRef.current = null
      const ok = await submitCards({
        cards: pending?.cards,
        regenerate: pending?.regenerate,
        provider: pending?.provider,
        variant: pending?.variant,
        model: pending?.model,
        thinking: pending?.thinking,
        quiet: false,
      })
      if (!ok) {
        autoSubmittedRef.current = null
      }
      void refreshEgress()
    } catch (err) {
      const apiErr = toApiError(err)
      setConsentError(`确认发送失败：${apiErr.message}`)
      onNotify(`确认发送失败：${apiErr.message}`)
    } finally {
      setConsentBusy(false)
    }
  }, [consentPlan, client, perspective, paperId, cardsView, refreshEgress, submitCards, onNotify, setEgressPlan])

  const setPerspective = useCallback(
    (next: 'profile' | 'generic') => {
      setPerspectiveOverride(next)
      void refreshCards(next)
    },
    [refreshCards],
  )

  const isModelUnconfigured = useMemo(() => {
    if (cardsError?.code === 'PROVIDER_NOT_CONFIGURED') return true
    if (egressPlan && egressPlan.destination === null) return true
    const bp = cardsView?.cards.blueprint
    const cl = cardsView?.cards.claims
    if (bp?.state === 'unavailable' && cl?.state === 'unavailable') return true
    return false
  }, [cardsError, egressPlan, cardsView])

  const needsEgressConsent = useMemo(() => {
    if (isModelUnconfigured) return false
    if (!egressPlan?.destination) return false
    if (egressPlan.destination.local) return false
    return !egressPlan.acknowledged
  }, [isModelUnconfigured, egressPlan])

  const getBlueprint = useCallback((): Partial<BlueprintContent> | undefined => {
    const base = cardsView?.cards.blueprint?.result?.content as BlueprintContent | undefined
    const preview = streamPreviews.blueprint as Partial<BlueprintContent> | undefined
    if (!base && !preview) return undefined
    return { ...(base ?? {}), ...(preview ?? {}) }
  }, [cardsView, streamPreviews])

  const getClaims = useCallback((): Partial<ClaimsContent> | undefined => {
    const base = cardsView?.cards.claims?.result?.content as ClaimsContent | undefined
    const preview = streamPreviews.claims as Partial<ClaimsContent> | undefined
    if (!base && !preview) return undefined
    return { ...(base ?? {}), ...(preview ?? {}) }
  }, [cardsView, streamPreviews])

  const getHotspots = useCallback(
    (figureId: string | null): Partial<HotspotsContent> | undefined => {
      if (!figureId) return undefined
      const key = `hotspots:${figureId}` as const
      const base = cardsView?.cards[key]?.result?.content as HotspotsContent | undefined
      const preview = streamPreviews[key] as Partial<HotspotsContent> | undefined
      if (!base && !preview) return undefined
      return { ...(base ?? {}), ...(preview ?? {}) }
    },
    [cardsView, streamPreviews],
  )

  const getRelevance = useCallback((): Partial<RelevanceContent> | undefined => {
    const base = cardsView?.cards.relevance?.result?.content as RelevanceContent | undefined
    const preview = streamPreviews.relevance as Partial<RelevanceContent> | undefined
    if (!base && !preview) return undefined
    return { ...(base ?? {}), ...(preview ?? {}) }
  }, [cardsView, streamPreviews])

  return {
    cardsView,
    egressPlan,
    consentPlan,
    consentError,
    cardsError,
    perspective,
    streamPreviews,
    slowCards,
    activeTaskIds,
    consentOpen,
    consentBusy,
    setConsentOpen,
    setPerspective,
    triggerGenerateAll,
    retryCard,
    beginSwitchModelRetry,
    cancelCard,
    confirmEgressAndGenerate,
    retryFetchConsentPlan,
    getBlueprint,
    getClaims,
    getHotspots,
    getRelevance,
    needsEgressConsent,
    isModelUnconfigured,
  }
}
