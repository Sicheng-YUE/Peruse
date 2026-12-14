import { useContext, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ApiContext } from '../api/context'
import { isAbortError, toApiError } from '../api/errors'
import type { ApiError } from '../api/types'
import type { EgressPlan } from '../api/v02Types'
import { Icon } from '../components/Icon'
import { arrowTarget } from '../lib/focus'
import { EgressConsentDialog } from '../panorama/EgressConsentDialog'
import { charCount } from './fields'
import { DEFAULT_PAPERLIBRARY_PATH, DOC_KIND_LABEL, TEXT_MAX, TEXT_MIN } from './labels'
import { precheckDocument } from './selection'
import { ProfileIcon, type ProfileIconName } from './ProfileIcon'
import { ProfileNotice } from './ProfileNotice'
import type { CandidateBatch, DocumentKind, ImportChannel, ProfileClient } from './types'

const TABS: { value: ImportChannel; label: string; icon: ProfileIconName }[] = [
  { value: 'text', label: '自然语言描述', icon: 'text' },
  { value: 'document', label: '上传我的论文或简历', icon: 'file' },
  { value: 'paperlibrary', label: '关联 PaperLibrary', icon: 'library' },
]

const DOC_KINDS = Object.keys(DOC_KIND_LABEL) as DocumentKind[]

type Running = { channel: ImportChannel; label: string; ctrl: AbortController } | null

/**
 * 多源导入条：三种渠道共用一个等待态；拿到候选批次后交给合并审阅抽屉。
 * 导入不改档案（契约），所以等待时编辑区照常可用；取消只是放弃这次结果。
 */
export function ImportBar({
  client,
  profileId,
  onBatch,
  enablePaperLibrary = false,
}: {
  client: ProfileClient
  profileId: string
  onBatch: (b: CandidateBatch) => void
  /** v0.2 默认关闭 PaperLibrary 扫描渠道（放 v0.3）；仅显式开启时展示 */
  enablePaperLibrary?: boolean
}) {
  const apiClient = useContext(ApiContext)
  const visibleTabs = enablePaperLibrary ? TABS : TABS.filter((t) => t.value !== 'paperlibrary')
  const [tab, setTab] = useState<ImportChannel>('text')
  const [running, setRunning] = useState<Running>(null)
  const [error, setError] = useState<{ channel: ImportChannel; error: ApiError } | null>(null)
  const [text, setText] = useState('')
  const [kind, setKind] = useState<DocumentKind>('cv')
  const [deep, setDeep] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [consentOpen, setConsentOpen] = useState(false)
  const [consentPlan, setConsentPlan] = useState<EgressPlan | null>(null)
  const [consentError, setConsentError] = useState<string | null>(null)
  const [consentBusy, setConsentBusy] = useState(false)
  const pendingConsentCallRef = useRef<{
    channel: ImportChannel
    label: string
    call: (signal: AbortSignal) => Promise<CandidateBatch>
  } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const tabsRef = useRef<HTMLDivElement>(null)
  const runningRef = useRef<Running>(null)

  useEffect(() => () => runningRef.current?.ctrl.abort(), [])

  const fetchProfileConsentPlan = async () => {
    if (!apiClient?.getGlobalEgressPlan) {
      setConsentError('当前环境不支持读取发送计划，请前往任意论文页确认发送权限。')
      return
    }
    setConsentError(null)
    setConsentPlan(null)
    try {
      const plan = await apiClient.getGlobalEgressPlan('profile_extract')
      setConsentPlan(plan)
    } catch (err) {
      setConsentError(toApiError(err).message)
    }
  }

  const run = async (channel: ImportChannel, label: string, call: (signal: AbortSignal) => Promise<CandidateBatch>) => {
    runningRef.current?.ctrl.abort()
    const ctrl = new AbortController()
    const r = { channel, label, ctrl }
    runningRef.current = r
    setRunning(r)
    setError(null)
    try {
      const batch = await call(ctrl.signal)
      if (runningRef.current !== r) return
      if (channel === 'text') setText('')
      onBatch(batch)
    } catch (e) {
      if (runningRef.current !== r || isAbortError(e)) return
      const apiErr = toApiError(e)
      if (apiErr.code === 'EGRESS_NOT_ACKNOWLEDGED' && apiClient?.acknowledgeEgress && apiClient?.getGlobalEgressPlan) {
        pendingConsentCallRef.current = { channel, label, call }
        setConsentOpen(true)
        void fetchProfileConsentPlan()
        return
      }
      setError({ channel, error: apiErr })
    } finally {
      if (runningRef.current === r) {
        runningRef.current = null
        setRunning(null)
      }
    }
  }

  const confirmProfileEgress = async () => {
    if (!apiClient?.acknowledgeEgress || !consentPlan?.destination) return
    setConsentBusy(true)
    setConsentError(null)
    try {
      await apiClient.acknowledgeEgress({
        provider: consentPlan.destination.provider,
        variant: consentPlan.destination.variant,
        scopes: ['paper', 'profile'],
      })
      setConsentOpen(false)
      const pending = pendingConsentCallRef.current
      pendingConsentCallRef.current = null
      if (pending) {
        void run(pending.channel, pending.label, pending.call)
      }
    } catch (err) {
      setConsentError(toApiError(err).message)
    } finally {
      setConsentBusy(false)
    }
  }

  const cancel = () => {
    runningRef.current?.ctrl.abort()
    runningRef.current = null
    setRunning(null)
  }

  const n = charCount(text)
  const textOk = n >= TEXT_MIN && n <= TEXT_MAX

  const pickFile = (file: File | undefined) => {
    if (!file) return
    const pre = precheckDocument(file)
    if (pre) return setError({ channel: 'document', error: pre })
    void run('document', `正在解析「${file.name}」并提炼候选…`, (signal) => client.importDocument(profileId, file, kind, { signal }))
  }

  const onTabKey = (e: ReactKeyboardEvent, i: number) => {
    const t = arrowTarget(e.key, i, visibleTabs.length, 'horizontal')
    if (t === null) return
    e.preventDefault()
    setTab(visibleTabs[t].value)
    tabsRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[t]?.focus()
  }

  const busy = running !== null
  const panelError = error && error.channel === tab ? error.error : null

  return (
    <section className="flex flex-col rounded-panel border border-line bg-panel" aria-label="多源导入" data-testid="import-bar">
      <div ref={tabsRef} role="tablist" aria-label="导入方式" className="flex flex-wrap gap-1 border-b border-line px-2 pt-2">
        {visibleTabs.map((t, i) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            id={`import-tab-${t.value}`}
            aria-controls={`import-panel-${t.value}`}
            aria-selected={tab === t.value}
            tabIndex={tab === t.value ? 0 : -1}
            onClick={() => setTab(t.value)}
            onKeyDown={(e) => onTabKey(e, i)}
            className={`xw-meta -mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 ${
              tab === t.value ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg'
            }`}
          >
            <ProfileIcon name={t.icon} size={15} />
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`import-panel-${tab}`} aria-labelledby={`import-tab-${tab}`} className="flex flex-col gap-3 p-4">
        {tab === 'text' && (
          <>
            <label htmlFor="import-text" className="xw-meta text-fg-muted">
              用 {TEXT_MIN}–{TEXT_MAX} 字写写你是谁、在做什么、对什么感兴趣。会发给默认模型提炼成候选条目，确认后才合入。
            </label>
            <textarea
              id="import-text"
              className="xw-input min-h-[104px] py-2"
              value={text}
              disabled={busy}
              placeholder="例：我是医学影像方向的博士生，在做胸片报告生成，关心视觉语言模型的幻觉问题……"
              onChange={(e) => setText(e.target.value)}
              aria-describedby="import-text-count"
            />
            <div className="flex flex-wrap items-center gap-3">
              <span id="import-text-count" className={`xw-meta ${n > TEXT_MAX ? 'text-error' : 'text-fg-muted'}`}>
                {n} 字{n < TEXT_MIN ? ` · 还差 ${TEXT_MIN - n} 字` : n > TEXT_MAX ? ` · 超出 ${n - TEXT_MAX} 字` : ''}
              </span>
              <button
                type="button"
                className="xw-btn xw-btn-primary ml-auto"
                disabled={!textOk || busy}
                onClick={() => void run('text', '正在调用模型提炼候选…', (signal) => client.importText(profileId, text, { signal }))}
              >
                提炼为候选
              </button>
            </div>
          </>
        )}

        {tab === 'document' && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="xw-meta text-fg-muted">文件类型</span>
              <div role="radiogroup" aria-label="文件类型" className="xw-segment">
                {DOC_KINDS.map((k, i) => (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={kind === k}
                    tabIndex={kind === k ? 0 : -1}
                    disabled={busy}
                    onClick={() => setKind(k)}
                    onKeyDown={(e) => {
                      const t = arrowTarget(e.key, i, DOC_KINDS.length, 'both')
                      if (t === null) return
                      e.preventDefault()
                      setKind(DOC_KINDS[t])
                      ;(e.currentTarget.parentElement?.children[t] as HTMLElement | undefined)?.focus()
                    }}
                  >
                    {DOC_KIND_LABEL[k]}
                  </button>
                ))}
              </div>
            </div>
            <div
              className={`relative flex flex-col items-center gap-2 rounded-ctl border border-dashed px-4 py-5 text-center ${
                dragOver ? 'border-accent bg-page' : 'border-line'
              }`}
              onDragOver={(e) => {
                e.preventDefault()
                if (!busy) setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(false)
                if (!busy) pickFile(e.dataTransfer.files[0])
              }}
              data-testid="doc-drop"
            >
              <p className="text-fg">
                拖入 .pdf / .docx / .md，或{' '}
                <button type="button" className="text-accent underline" disabled={busy} onClick={() => fileRef.current?.click()}>
                  选择文件
                </button>
              </p>
              <p className="xw-meta text-fg-muted">
                解析出的正文会发给默认模型提炼。文件不进入论文库，处理完即清理。
              </p>
              <input
                ref={fileRef}
                type="file"
                className="sr-only"
                tabIndex={-1}
                accept=".pdf,.docx,.md"
                aria-label="选择我的论文或简历"
                onChange={(e) => {
                  pickFile(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
            </div>
          </>
        )}

        {enablePaperLibrary && tab === 'paperlibrary' && (
          <>
            <p className="text-fg">
              只读扫描本机 PaperLibrary 的 <code>TAGS.md</code> 与 <code>papers/*/meta.yaml</code>，在本地聚合领域、主题和代表作，不调用模型。
            </p>
            <ul className="xw-meta flex list-disc flex-col gap-0.5 pl-5 text-fg-muted">
              <li>绝不写入库内任何文件；不读取 writing/、figures/ 下的偏好文件。</li>
              <li>
                库目录由本地服务的 <code>XUNWEN_PAPERLIBRARY_DIR</code> 配置，默认 <code>{DEFAULT_PAPERLIBRARY_PATH}</code>。
              </li>
            </ul>
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2">
                <input type="checkbox" checked={deep} disabled={busy} onChange={(e) => setDeep(e.target.checked)} className="accent-[var(--xw-accent)]" />
                <span>深度提炼</span>
                <span className="xw-meta text-fg-muted">按 START_HERE.md 抽样读最多 3 份 notes.md</span>
              </label>
              <button
                type="button"
                className="xw-btn xw-btn-primary ml-auto"
                disabled={busy}
                onClick={() =>
                  void run('paperlibrary', deep ? '正在只读扫描并深度提炼…' : '正在只读扫描 PaperLibrary…', (signal) =>
                    client.importPaperLibrary(profileId, deep, { signal }),
                  )
                }
              >
                <Icon name="retry" size={15} /> 同步
              </button>
            </div>
          </>
        )}

        {running && running.channel === tab && (
          <div className="flex items-center gap-2 text-fg-muted" role="status" aria-live="polite">
            <Icon name="spinner" size={16} />
            <span className="flex-1">{running.label}</span>
            <button type="button" className="xw-btn xw-btn-ghost" onClick={cancel}>
              取消
            </button>
          </div>
        )}
        {running && running.channel !== tab && (
          <p className="xw-meta text-fg-muted" role="status">
            另一种导入正在进行（{TABS.find((t) => t.value === running.channel)?.label}），完成后会打开合并审阅。
          </p>
        )}
        {panelError && (
          <ProfileNotice
            error={panelError}
          />
        )}
      </div>
      <EgressConsentDialog
        open={consentOpen}
        plan={consentPlan}
        errorMessage={consentError}
        busy={consentBusy}
        onConfirm={() => void confirmProfileEgress()}
        onRetryPlan={() => void fetchProfileConsentPlan()}
        onClose={() => {
          setConsentOpen(false)
          pendingConsentCallRef.current = null
        }}
      />
    </section>
  )
}
