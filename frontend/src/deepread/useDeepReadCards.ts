import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError, toApiError } from '../api/errors'
import type { ApiClient, ApiError } from '../api/types'
import type {
  CardEvent,
  CardKey,
  CardState,
  CardsAccepted,
  CardsView,
  ModulesContent,
  SymbolsContent,
} from '../api/v02Types'

function isCardsAccepted(res: CardsAccepted | CardsView): res is CardsAccepted {
  return 'task_id' in res && Array.isArray(res.cards)
}

export interface UseDeepReadCardsOptions {
  client: ApiClient | null
  paperId: string
  initialCardsView: CardsView | null
  onNotify?: (msg: string) => void
  onFallbackRetry?: () => void
}

/**
 * 精读页卡片实时状态管理：
 * - 承接 App.tsx 加载的 initialCardsView
 * - 支持对 modules / symbols 单卡重试、取消与 SSE 进度订阅
 * - 局部失败只影响单卡，不影响原文阅读与其他卡片
 */
export function useDeepReadCards({
  client,
  paperId,
  initialCardsView,
  onNotify,
  onFallbackRetry,
}: UseDeepReadCardsOptions) {
  const [cardsOverride, setCardsOverride] = useState<CardsView | null | undefined>(undefined)
  const [slowCards, setSlowCards] = useState<Partial<Record<CardKey, number>>>({})
  const [activeTaskIds, setActiveTaskIds] = useState<Partial<Record<CardKey, string>>>({})
  const [thinkingByCard, setThinkingByCard] = useState<Partial<Record<CardKey, string>>>({})
  const [prevSync, setPrevSync] = useState({ paperId, initialCardsView })

  if (prevSync.paperId !== paperId || prevSync.initialCardsView !== initialCardsView) {
    const paperChanged = prevSync.paperId !== paperId
    setPrevSync({ paperId, initialCardsView })
    setCardsOverride(undefined)
    if (paperChanged) {
      setSlowCards({})
      setActiveTaskIds({})
      setThinkingByCard({})
    }
  }

  const cardsView = cardsOverride !== undefined ? cardsOverride : initialCardsView
  const unsubsRef = useRef<Map<string, () => void>>(new Map())
  const autoSubmittedRef = useRef<string | null>(null)

  const cleanup = useCallback(() => {
    for (const unsub of unsubsRef.current.values()) unsub()
    unsubsRef.current.clear()
  }, [])

  useEffect(() => {
    cleanup()
    autoSubmittedRef.current = null
    return cleanup
  }, [paperId, cleanup])

  const patchCard = useCallback(
    (cardKey: CardKey, updater: (prev: CardState<unknown>) => CardState<unknown>) => {
      setCardsOverride((prev) => {
        const base = prev !== undefined ? prev : initialCardsView
        if (!base) return base
        const current: CardState<unknown> = base.cards[cardKey] ?? {
          key: cardKey,
          state: 'missing',
          task_id: null,
          error: null,
          result: null,
        }
        return {
          ...base,
          cards: {
            ...base.cards,
            [cardKey]: updater(current),
          },
        }
      })
    },
    [initialCardsView],
  )

  const refreshCards = useCallback(async () => {
    if (!client?.getPaperCards || !paperId) return
    try {
      const next = await client.getPaperCards(paperId)
      setCardsOverride(next)
    } catch (err) {
      if (!isAbortError(err)) {
        // 保持当前已加载内容，不覆盖原文
      }
    }
  }, [client, paperId])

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
            patchCard(ev.data.card, (prev) => ({ ...prev, state: 'running', task_id: taskId, error: null }))
          } else if (ev.type === 'thinking') {
            const card = ev.data.card
            if (card) {
              setThinkingByCard((prev) => ({ ...prev, [card]: (prev[card] ?? '') + ev.data.delta }))
            }
          } else if (ev.type === 'card_slow') {
            setSlowCards((prev) => ({ ...prev, [ev.data.card]: ev.data.elapsed_ms }))
          } else if (ev.type === 'card_done') {
            const card = ev.data.card
            setSlowCards((prev) => {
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
            setActiveTaskIds((prev) => {
              const next = { ...prev }
              delete next[card]
              return next
            })
            patchCard(card, (prev) => ({ ...prev, state: 'failed', task_id: null, error }))
          } else if (ev.type === 'done' || ev.type === 'error') {
            unsubsRef.current.get(taskId)?.()
            unsubsRef.current.delete(taskId)
            void refreshCards()
          }
        },
        onStreamClosed: () => {
          unsubsRef.current.delete(taskId)
          void refreshCards()
        },
        onError: () => {
          unsubsRef.current.delete(taskId)
          void refreshCards()
        },
      })
      unsubsRef.current.set(taskId, unsub)
    },
    [client, paperId, patchCard, refreshCards],
  )

  // 自动接续从全景页或后台预热中仍在排队/生成中的任意卡片任务
  useEffect(() => {
    if (!cardsView || !client?.subscribePaperCards || !paperId) return
    const byTask = new Map<string, CardKey[]>()
    for (const [key, card] of Object.entries(cardsView.cards)) {
      if (card && (card.state === 'queued' || card.state === 'running') && card.task_id) {
        const list = byTask.get(card.task_id) ?? []
        list.push(key as CardKey)
        byTask.set(card.task_id, list)
      }
    }
    for (const [taskId, keys] of byTask.entries()) {
      subscribeTask(taskId, keys)
    }
  }, [cardsView, client, paperId, subscribeTask])

  // 直接进入精读页时，若已开启自动生成且关键解读卡片缺失，则自动触发整批生成（无需先去全景页或逐个手点）
  useEffect(() => {
    if (!cardsView || !client?.createPaperCards || client.kind === 'mock' || !paperId) return
    if (!cardsView.auto_generate) return
    const runKey = `${paperId}:${cardsView.doc_version}:${cardsView.perspective}`
    if (autoSubmittedRef.current === runKey) return

    const needed = (['blueprint', 'claims', 'modules', 'symbols'] as const).filter((k) => {
      const st = cardsView.cards[k]?.state
      return !st || st === 'missing' || st === 'stale'
    })
    const anyActive = Object.values(cardsView.cards).some(
      (st) => st && (st.state === 'queued' || st.state === 'running'),
    )
    if (needed.length === 0 || anyActive) return

    let cancelled = false
    void Promise.resolve().then(async () => {
      if (cancelled || autoSubmittedRef.current === runKey) return
      autoSubmittedRef.current = runKey
      try {
        const res = await client.createPaperCards!(paperId, { perspective: cardsView.perspective })
        if (cancelled) return
        if (isCardsAccepted(res)) {
          for (const key of res.cards) {
            patchCard(key, (prev) => ({ ...prev, state: 'queued', task_id: res.task_id, error: null }))
          }
          subscribeTask(res.task_id, res.cards)
        } else {
          setCardsOverride(res)
        }
      } catch {
        // 静默降级：保留手动「生成卡片」入口，不打扰正文阅读
      }
    })
    return () => {
      cancelled = true
    }
  }, [cardsView, client, paperId, patchCard, subscribeTask])

  const retryCard = useCallback(
    async (cardKey: CardKey) => {
      if (!client?.createPaperCards || !paperId) {
        onFallbackRetry?.()
        return
      }
      if (client.kind === 'mock') {
        onFallbackRetry?.()
        return
      }
      patchCard(cardKey, (prev) => ({ ...prev, state: 'queued', error: null }))
      try {
        const res = await client.createPaperCards(paperId, { cards: [cardKey], regenerate: true })
        if (isCardsAccepted(res)) {
          subscribeTask(res.task_id, res.cards)
        } else {
          setCardsOverride(res)
        }
      } catch (err) {
        const apiErr: ApiError = toApiError(err)
        patchCard(cardKey, (prev) => ({
          ...prev,
          state: apiErr.code === 'PROVIDER_NOT_CONFIGURED' ? 'unavailable' : 'failed',
          error: apiErr,
        }))
        onNotify?.(`重试失败：${apiErr.message}`)
      }
    },
    [client, paperId, onFallbackRetry, onNotify, patchCard, subscribeTask],
  )

  const cancelCard = useCallback(
    async (cardKey: CardKey) => {
      const taskId = activeTaskIds[cardKey]
      if (!taskId || !client?.cancelCardTask) return
      try {
        await client.cancelCardTask(taskId, cardKey)
        onNotify?.('已请求取消该卡片生成')
      } catch (err) {
        onNotify?.(`取消失败：${toApiError(err).message}`)
      }
    },
    [activeTaskIds, client, onNotify],
  )

  const modulesCard = cardsView?.cards.modules
  const symbolsCard = cardsView?.cards.symbols
  const modulesContent = modulesCard?.result?.content as ModulesContent | undefined
  const symbolsContent = symbolsCard?.result?.content as SymbolsContent | undefined

  return {
    cardsView,
    modulesCard,
    symbolsCard,
    modulesContent,
    symbolsContent,
    slowCards,
    activeTaskIds,
    thinkingByCard,
    retryCard,
    cancelCard,
  }
}
