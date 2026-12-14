import { useContext, useEffect, useId, useRef, useState } from 'react'
import { ApiContext } from '../api/context'
import { toApiError } from '../api/errors'
import type { MockDemoState } from '../api/v02Types'
import { useFocusTrap, useRestoreWindowScroll } from '../lib/focus'
import { GuideSettings } from '../guide/GuideSettings'
import { useGuideConfig } from '../guide/context'
import { useProfileApi } from '../profile/context'
import { useProfiles } from '../profile/useProfiles'
import { useTheme } from '../theme/context'
import { APPEARANCE_LABELS, type Appearance } from '../theme/theme'
import { EgressLogList } from './EgressLogList'
import { Icon } from './Icon'
import { Segment } from './Segment'

export function SettingsDrawer({
  open,
  onClose,
  apiMode,
  onChangeApiMode,
  demoState,
  onDemoStateChange,
  onOpenProfile,
  activeProfileName,
  onProfileChanged,
  paperId,
  onTemplateChanged,
}: {
  open: boolean
  onClose: () => void
  /** 仅开发模式提供：数据来源切换 */
  apiMode?: 'http' | 'mock'
  onChangeApiMode?: (mode: 'http' | 'mock') => void
  /** 仅 client.kind === 'mock' 时展示异常态演示 */
  demoState?: MockDemoState
  onDemoStateChange?: (s: MockDemoState) => void
  onOpenProfile?: () => void
  activeProfileName?: string | null
  onProfileChanged?: (profileName: string | null) => void
  /** 当前打开的论文（有则显示学科模板选择） */
  paperId?: string | null
  onTemplateChanged?: () => void
}) {
  const client = useContext(ApiContext)
  const profileClient = useProfileApi()
  const { items: profiles, activeId: activeProfileId, setActiveLocal, reload: reloadProfiles } = useProfiles(profileClient)
  const { prefs, mode, setAppearance } = useTheme()
  const guideConfig = useGuideConfig()
  const [profileSwitching, setProfileSwitching] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [revokingKey, setRevokingKey] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'general' | 'models' | 'privacy'>('general')
  const profileSelectId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  useFocusTrap(panelRef, open)
  useRestoreWindowScroll(open)

  useEffect(() => {
    if (!open) return
    const prev = document.activeElement as HTMLElement | null
    panelRef.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      prev?.focus?.({ preventScroll: true })
    }
  }, [open, onClose])

  useEffect(() => {
    if (open && profileClient) {
      void reloadProfiles()
    }
  }, [open, profileClient, reloadProfiles])

  if (!open) return null

  const isMock = client?.kind === 'mock'
  const activeProfileObj = profiles?.find((p) => p.id === activeProfileId) ?? null
  const displayProfileName = activeProfileObj?.name ?? activeProfileName ?? null

  const handleProfileChange = async (nextId: string) => {
    if (!profileClient || !nextId || nextId === activeProfileId) return
    setProfileSwitching(true)
    setProfileError(null)
    try {
      const res = await profileClient.setActiveProfile(nextId)
      setActiveLocal(res.active_profile_id)
      const nextName = profiles?.find((p) => p.id === res.active_profile_id)?.name ?? null
      onProfileChanged?.(nextName)
    } catch (err) {
      setProfileError(toApiError(err).message)
    } finally {
      setProfileSwitching(false)
    }
  }

  return (
    <div
      className="drawer-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        className="drawer-panel"
      >
        <div className="drawer-header">
          <h2 id="settings-title">设置</h2>
          <button type="button" className="icon-btn icon-btn-square" onClick={onClose} aria-label="关闭设置">
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="segmented drawer-tabs" role="tablist" aria-label="设置分类">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'general'}
            className="segmented-item"
            onClick={() => setActiveTab('general')}
          >
            偏好与画像
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'models'}
            className="segmented-item"
            onClick={() => setActiveTab('models')}
          >
            模型与密钥
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'privacy'}
            className="segmented-item"
            onClick={() => setActiveTab('privacy')}
          >
            隐私与记录
          </button>
        </div>

        {activeTab === 'general' && (
        <>
        <section className="setting-group">
          <div className="setting-label">外观</div>
          <Segment<Appearance>
            label="亮暗模式"
            value={prefs.appearance}
            onChange={setAppearance}
            options={(['system', 'light', 'dark'] as const).map((v) => ({
              value: v,
              label: APPEARANCE_LABELS[v],
            }))}
          />
          {prefs.appearance === 'system' && (
            <p className="setting-desc">当前系统为{mode === 'dark' ? '暗色' : '亮色'} · 设置保存在本浏览器</p>
          )}
        </section>

        <section className="setting-group">
          <div className="setting-label">个人研究画像</div>
          <div className="block-persona">
            <div className="encoding-label persona">
              {displayProfileName ? `当前画像 · ${displayProfileName}` : '尚未配置个人研究画像'}
            </div>
            <p className="setting-desc" style={{ color: 'var(--fg-secondary)' }}>
              {displayProfileName
                ? '全景页与章节热力条已基于当前画像生成个人视角。'
                : '配置画像后可在全景页与章节热力条看到与你课题的相关度。'}
            </p>
          </div>
          {profiles && profiles.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label className="setting-desc" htmlFor={profileSelectId}>
                切换当前研究画像
              </label>
              <select
                id={profileSelectId}
                aria-label="切换研究画像"
                className="qa-input"
                value={activeProfileId ?? ''}
                disabled={profileSwitching}
                onChange={(e) => void handleProfileChange(e.target.value)}
              >
                {!activeProfileId && <option value="">请选择研究画像</option>}
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {profileError && (
                <div style={{ fontSize: 14, color: 'var(--warn-text)' }} role="alert">
                  {profileError}
                </div>
              )}
            </div>
          )}
          {onOpenProfile && (
            <div>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  onOpenProfile()
                  onClose()
                }}
              >
                管理研究画像
              </button>
            </div>
          )}
        </section>

        {guideConfig && <GuideSettings config={guideConfig} paperId={paperId} onTemplateChanged={onTemplateChanged} section="reading" />}
        </>
        )}

        {activeTab === 'models' && guideConfig && (
          <GuideSettings config={guideConfig} paperId={paperId} onTemplateChanged={onTemplateChanged} section="models" />
        )}

        {activeTab === 'privacy' && (
        <>
        {guideConfig?.settings && Object.keys(guideConfig.settings.egress_ack).length > 0 && client?.revokeEgressAck && (
          <section className="setting-group" aria-label="已授权模型目的地" data-testid="egress-ack-list">
            <div className="setting-label">已授权发送目的地</div>
            <p className="setting-desc">撤销授权会立即中断正在发往该目的地的流式请求，下次发送前需重新确认。</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {Object.entries(guideConfig.settings.egress_ack).map(([key, entry]) => {
                const [provId, varId] = key.split(':')
                const prov = guideConfig.providers?.find((p) => p.id === provId)
                const variant = prov?.variants.find((v) => v.id === varId)
                const scopeText = entry.scopes.map((s) => (s === 'paper' ? '论文内容' : '画像摘要')).join(' + ')
                return (
                  <div
                    key={key}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '8px 10px',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 6,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>
                        {prov?.name ?? provId}
                        {variant && prov && prov.variants.length > 1 ? `（${variant.name}）` : ''}
                      </div>
                      <div className="setting-desc">已授权：{scopeText}</div>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={revokingKey === key}
                      onClick={async () => {
                        setRevokingKey(key)
                        setRevokeError(null)
                        try {
                          await client.revokeEgressAck?.({
                            provider: provId,
                            variant: varId,
                            scopes: entry.scopes,
                          })
                          await guideConfig.reload()
                        } catch (err) {
                          setRevokeError(toApiError(err).message)
                        } finally {
                          setRevokingKey(null)
                        }
                      }}
                    >
                      {revokingKey === key ? '撤销中…' : '撤销授权'}
                    </button>
                  </div>
                )
              })}
            </div>
            {revokeError && (
              <div style={{ fontSize: 14, color: 'var(--warn-text)' }} role="alert">
                {revokeError}
              </div>
            )}
          </section>
        )}

        <EgressLogList client={client} open={open && activeTab === 'privacy'} providers={guideConfig?.providers} />
        </>
        )}

        {isMock && demoState && onDemoStateChange && (
          <section className="setting-group" style={{ paddingTop: 14, borderTop: '1px solid var(--border-default)' }}>
            <div className="setting-label">异常状态演示（Mock）</div>
            <p className="setting-desc">验证 AI 加载或超时不阻塞原文与原图阅读。</p>
            <div className="segmented" role="tablist" aria-label="演示状态">
              <button
                type="button"
                role="tab"
                aria-selected={demoState === 'normal'}
                className="segmented-item"
                onClick={() => onDemoStateChange('normal')}
              >
                正常
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={demoState === 'loading'}
                className="segmented-item"
                onClick={() => onDemoStateChange('loading')}
              >
                AI 加载中
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={demoState === 'timeout'}
                className="segmented-item"
                onClick={() => onDemoStateChange('timeout')}
              >
                局部超时
              </button>
            </div>
          </section>
        )}

        {apiMode && onChangeApiMode && (
          <section className="setting-group" style={{ paddingTop: 14, borderTop: '1px solid var(--border-default)' }}>
            <div className="setting-label">数据来源（开发）</div>
            <Segment<'http' | 'mock'>
              label="数据来源"
              value={apiMode}
              onChange={onChangeApiMode}
              options={[
                { value: 'http', label: '本地后端 /api' },
                { value: 'mock', label: '内置 mock' },
              ]}
            />
            <p className="setting-desc">切换后页面会重新加载。生产构建始终连接本地后端。</p>
          </section>
        )}
      </div>
    </div>
  )
}
