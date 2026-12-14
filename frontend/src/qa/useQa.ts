import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError, toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import type { GuideConfigValue } from '../guide/context'
import type { ModelChoice } from '../guide/models'
import type { Lang } from '../guide/types'
import { perfCancel, perfEndAfterPaint, perfStart } from '../lib/perf'
import type { AskAccepted, AskAction, AskEvent, AskPhase, AskRequest, AskSelection, AskThread, QaClient } from './types'

export interface RunningAskTask {
  taskId: string
  threadId: string
  messageId: string
  action: AskAction
  selection: AskSelection
  question: string | null
  lang: Lang
  progress: { phase: AskPhase; message: string } | null
  attempt: number
  streamingText: string
  thinking: string
}

export interface QaFailure {
  error: ApiError
  taskId?: string
  req: AskRequest
}

interface SavedAskTask {
  taskId: string
  threadId: string
  messageId: string
  action: AskAction
  selection: AskSelection
  question: string | null
  lang: Lang
  lastEventId: number
}

const storageKey = (paperId: string) => `xw:qa:task:${paperId}`

function readSaved(paperId: string): SavedAskTask | null {
  try {
    const raw = sessionStorage.getItem(storageKey(paperId))
    if (!raw) return null
    const p = JSON.parse(raw) as Partial<SavedAskTask>
    if (
      typeof p.taskId !== 'string' ||
      typeof p.threadId !== 'string' ||
      typeof p.messageId !== 'string' ||
      typeof p.action !== 'string' ||
      typeof p.lang !== 'string' ||
      !p.selection
    ) {
      return null
    }
    return {
      taskId: p.taskId,
      threadId: p.threadId,
      messageId: p.messageId,
      action: p.action as AskAction,
      selection: p.selection,
      question: typeof p.question === 'string' ? p.question : null,
      lang: p.lang as Lang,
      lastEventId: typeof p.lastEventId === 'number' && p.lastEventId > 0 ? p.lastEventId : 0,
    }
  } catch {
    return null
  }
}

function writeSaved(paperId: string, saved: SavedAskTask): void {
  try {
    sessionStorage.setItem(storageKey(paperId), JSON.stringify(saved))
  } catch {
    // 隐私模式禁用 storage 时静默降级
  }
}

function clearSaved(paperId: string): void {
  try {
    sessionStorage.removeItem(storageKey(paperId))
  } catch {
    // ignore
  }
}

/** 选区问答实际使用的模型（只用于前端检查配置就绪态，对齐 api-f3.md「生成与论文前缀」） */
export function resolveQaModel(config: GuideConfigValue | null): ModelChoice | null {
  const settings = config?.settings
  if (!settings) return null
  const useChoice = settings.models_by_use.selection_qa
  if (useChoice) return { provider: useChoice.provider, variant: useChoice.variant, model: useChoice.model }
  return { provider: settings.provider, variant: settings.variant, model: settings.model }
}

export function useQa(
  client: QaClient | null,
  config: GuideConfigValue | null,
  paperId: string,
  enabled: boolean,
  onResume?: () => void,
) {
  const [threads, setThreads] = useState<AskThread[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [running, setRunning] = useState<RunningAskTask | null>(null)
  const [failure, setFailure] = useState<QaFailure | null>(null)

  const alive = useRef(true)
  const unsub = useRef<(() => void) | null>(null)
  const listAbort = useRef<AbortController | null>(null)
  const onResumeRef = useRef(onResume)
  useEffect(() => {
    onResumeRef.current = onResume
  }, [onResume])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      unsub.current?.()
      listAbort.current?.abort()
    }
  }, [])

  const loadThreads = useCallback(async () => {
    if (!client || !enabled) return
    listAbort.current?.abort()
    const ctl = new AbortController()
    listAbort.current = ctl
    setLoading(true)
    try {
      const res = await client.listThreads(paperId, { signal: ctl.signal })
      if (!alive.current || ctl.signal.aborted) return
      setThreads(res.items)
      setLoadError(null)
    } catch (e) {
      if (!alive.current || isAbortError(e)) return
      setLoadError(toApiError(e))
    } finally {
      if (alive.current && listAbort.current === ctl) setLoading(false)
    }
  }, [client, enabled, paperId])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadThreads()
  }, [loadThreads])

  const finish = useCallback(
    (req: AskRequest, taskId: string, error: ApiError | null) => {
      unsub.current?.()
      unsub.current = null
      clearSaved(paperId)
      setRunning(null)
      if (error) setFailure({ error, taskId, req })
      // 终态后以 GET /api/papers/{id}/threads 为准（api-f3.md）
      void loadThreads()
    },
    [loadThreads, paperId],
  )

  const follow = useCallback(
    (initial: RunningAskTask, req: AskRequest, afterEventId = 0) => {
      if (!client) return
      let cursor = afterEventId
      const persist = () => {
        writeSaved(paperId, {
          taskId: initial.taskId,
          threadId: initial.threadId,
          messageId: initial.messageId,
          action: initial.action,
          selection: initial.selection,
          question: initial.question,
          lang: initial.lang,
          lastEventId: cursor,
        })
      }
      persist()
      unsub.current?.()

      const onEvent = (ev: AskEvent) => {
        if (!alive.current) return
        if (ev.id !== null && ev.id > cursor) {
          cursor = ev.id
          persist()
        }
        switch (ev.type) {
          case 'progress':
            setRunning((r) => (r && r.taskId === initial.taskId ? { ...r, progress: { ...ev.data.progress } } : r))
            break
          case 'thinking':
            setRunning((r) => {
              if (!r || r.taskId !== initial.taskId) return r
              if (ev.data.attempt > r.attempt) {
                return { ...r, attempt: ev.data.attempt, streamingText: '', thinking: ev.data.delta }
              }
              if (ev.data.attempt < r.attempt) return r
              return { ...r, thinking: r.thinking + ev.data.delta }
            })
            break
          case 'answer_delta':
            if (ev.data.delta) perfEndAfterPaint('selection-first-char')
            setRunning((r) => {
              if (!r || r.taskId !== initial.taskId) return r
              // 契约：收到更大的 attempt 时清空当前预览再追加
              if (ev.data.attempt > r.attempt) {
                return { ...r, attempt: ev.data.attempt, streamingText: ev.data.delta, thinking: '' }
              }
              if (ev.data.attempt < r.attempt) return r
              return { ...r, streamingText: r.streamingText + ev.data.delta }
            })
            break
          case 'done':
            // 没有逐字增量（整段答案一次到达）时，答案出现即首字可见：此处结束而不是放弃
            perfEndAfterPaint('selection-first-char', { via: 'done' })
            finish(req, initial.taskId, null)
            break
          case 'error':
            perfCancel('selection-first-char')
            finish(req, initial.taskId, ev.data.error)
            break
        }
      }

      const confirm = async () => {
        try {
          const t = await client.getAskTask(initial.taskId)
          if (!alive.current) return
          if (t.status === 'succeeded') finish(req, initial.taskId, null)
          else if (t.status === 'failed') finish(req, initial.taskId, t.error)
          else {
            // 断线续传：只用客户端最后消费的事件 ID，绝不用服务端 last_event_id（同 F2）
            unsub.current = client.subscribeAskTask(
              initial.taskId,
              { onEvent, onStreamClosed: () => void confirm(), onError },
              { afterEventId: cursor },
            )
          }
        } catch (e) {
          if (alive.current) finish(req, initial.taskId, toApiError(e))
        }
      }

      const onError = (e: ApiError) => finish(req, initial.taskId, e)
      unsub.current = client.subscribeAskTask(
        initial.taskId,
        { onEvent, onStreamClosed: () => void confirm(), onError },
        { afterEventId: cursor },
      )
    },
    [client, finish, paperId],
  )

  // 刷新恢复：存在未结束的问答任务时确认状态并用最后消费的事件 ID 续传
  const resumed = useRef(false)
  useEffect(() => {
    if (!client || !enabled || resumed.current) return
    resumed.current = true
    const saved = readSaved(paperId)
    if (!saved) return
    void (async () => {
      try {
        const t = await client.getAskTask(saved.taskId)
        if (!alive.current) return
        const req: AskRequest = {
          action: saved.action,
          selection: saved.selection,
          ...(saved.action === 'followup' && saved.question ? { question: saved.question } : {}),
          ...(saved.action !== 'explain_zh' && saved.action !== 'explain_en' && saved.action !== 'translate'
            ? { lang: saved.lang }
            : {}),
          thread_id: saved.threadId,
        }
        if (t.status === 'succeeded') {
          clearSaved(paperId)
          void loadThreads()
        } else if (t.status === 'failed') {
          clearSaved(paperId)
          void loadThreads()
          if (t.error) setFailure({ error: t.error, taskId: saved.taskId, req })
        } else {
          const run: RunningAskTask = {
            taskId: saved.taskId,
            threadId: saved.threadId,
            messageId: saved.messageId,
            action: saved.action,
            selection: saved.selection,
            question: saved.question,
            lang: saved.lang,
            progress: { ...t.progress },
            attempt: 1,
            streamingText: '',
            thinking: '',
          }
          setRunning(run)
          onResumeRef.current?.()
          follow(run, req, saved.lastEventId)
        }
      } catch {
        clearSaved(paperId)
      }
    })()
  }, [client, enabled, paperId, loadThreads, follow])

  const ask = useCallback(
    async (input: {
      action: AskAction
      selection: AskSelection
      question?: string
      lang?: Lang
      threadId?: string
    }): Promise<{ accepted?: AskAccepted; error?: ApiError }> => {
      if (!client || running) return {}
      perfStart('selection-first-char', { detail: { action: input.action, cache: 'cold' } })
      const lang: Lang =
        input.action === 'explain_zh'
          ? 'zh'
          : input.action === 'explain_en'
            ? 'en'
            : (input.lang ?? config?.settings?.lang ?? 'zh')
      const includeLang =
        input.action === 'translate'
          ? Boolean(input.lang)
          : input.action !== 'explain_zh' && input.action !== 'explain_en'
      const req: AskRequest = {
        action: input.action,
        selection: input.selection,
        ...(input.action === 'followup' && input.question?.trim() ? { question: input.question.trim() } : {}),
        ...(includeLang ? { lang } : {}),
        ...(input.threadId ? { thread_id: input.threadId } : {}),
      }
      setFailure(null)
      try {
        const accepted = await client.ask(paperId, req)
        if (!alive.current) return { accepted }
        const run: RunningAskTask = {
          taskId: accepted.task_id,
          threadId: accepted.thread_id,
          messageId: accepted.assistant_message_id,
          action: req.action,
          selection: req.selection,
          question: req.question ?? null,
          lang,
          progress: { phase: 'queued', message: '已提交，等待回答…' },
          attempt: 1,
          streamingText: '',
          thinking: '',
        }
        setRunning(run)
        follow(run, req, 0)
        return { accepted }
      } catch (e) {
        const apiErr = toApiError(e)
        perfCancel('selection-first-char')
        if (alive.current) setFailure({ error: apiErr, req })
        return { error: apiErr }
      }
    },
    [client, running, config, paperId, follow],
  )

  const retryByTaskId = useCallback(
    async (taskId: string, req: AskRequest, threadId: string, messageId: string) => {
      if (!client || running) return
      setFailure(null)
      try {
        const accepted = await client.retryTask(taskId)
        if (!alive.current) return
        const lang: Lang = req.action === 'explain_zh' ? 'zh' : req.action === 'explain_en' ? 'en' : (req.lang ?? 'zh')
        const run: RunningAskTask = {
          taskId: accepted.task_id,
          threadId,
          messageId,
          action: req.action,
          selection: req.selection,
          question: req.question ?? null,
          lang,
          progress: { phase: 'queued', message: '正在重试…' },
          attempt: 1,
          streamingText: '',
          thinking: '',
        }
        setRunning(run)
        follow(run, req, 0)
      } catch (e) {
        if (alive.current) setFailure({ error: toApiError(e), taskId, req })
      }
    },
    [client, running, follow],
  )

  const retry = useCallback(async () => {
    if (!failure || !client || running) return
    const f = failure
    if (f.taskId && f.error.retryable) {
      await retryByTaskId(f.taskId, f.req, f.req.thread_id ?? '', '')
      return
    }
    setFailure(null)
    await ask({
      action: f.req.action,
      selection: f.req.selection,
      question: f.req.question,
      lang: f.req.lang,
      threadId: f.req.thread_id,
    })
  }, [failure, client, running, retryByTaskId, ask])

  const dismissFailure = useCallback(() => setFailure(null), [])

  return {
    threads,
    loading,
    loadError,
    running,
    failure,
    choice: resolveQaModel(config),
    reload: loadThreads,
    ask,
    retry,
    retryByTaskId,
    dismissFailure,
  }
}

export type QaState = ReturnType<typeof useQa>
