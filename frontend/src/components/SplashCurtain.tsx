import { useEffect, useState } from 'react'

const SPLASH_SESSION_KEY = 'xunwen.splash.seen.v22'

/**
 * 书卷启封开屏动画：
 * - 首次进入会话展示 ~1.45s（朱砂方印落章 → 墨线舒展 → 衬线题签渐显 → 书封向上掀开）
 * - 点击任意位置或按 Esc 立即跳过；支持从书架左上角印章重温。
 */
export function SplashCurtain({
  replaySignal = 0,
}: {
  replaySignal?: number
}) {
  const [phase, setPhase] = useState<'hidden' | 'enter' | 'exit'>(() => {
    if (typeof window === 'undefined') return 'hidden'
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return 'hidden'
    }
    try {
      if (sessionStorage.getItem(SPLASH_SESSION_KEY) === '1') return 'hidden'
      sessionStorage.setItem(SPLASH_SESSION_KEY, '1')
    } catch {
      // ignore storage errors
    }
    return 'enter'
  })

  useEffect(() => {
    if (replaySignal > 0) {
      setPhase('enter')
    }
  }, [replaySignal])

  useEffect(() => {
    if (phase !== 'enter') return
    const exitTimer = window.setTimeout(() => setPhase('exit'), 1180)
    const hideTimer = window.setTimeout(() => setPhase('hidden'), 1720)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') {
        setPhase('exit')
        window.setTimeout(() => setPhase('hidden'), 320)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(exitTimer)
      window.clearTimeout(hideTimer)
      window.removeEventListener('keydown', onKey)
    }
  }, [phase])

  if (phase === 'hidden') return null

  return (
    <div
      className={`xw-splash${phase === 'exit' ? ' is-exit' : ''}`}
      role="presentation"
      onClick={() => {
        setPhase('exit')
        window.setTimeout(() => setPhase('hidden'), 320)
      }}
      data-testid="splash-curtain"
    >
      <div className="xw-splash-frame">
        <div className="xw-splash-rule-top" aria-hidden="true" />
        <div className="xw-splash-seal" aria-hidden="true">
          <span>循</span>
        </div>
        <div className="xw-splash-wordmark">循 文</div>
        <div className="xw-splash-latin">XUNWEN · ARCHIVAL MONOGRAPH READER</div>
        <div className="xw-splash-rule-mid" aria-hidden="true" />
        <div className="xw-splash-motto">展卷明理 · 逐段见微</div>
      </div>
      <div className="xw-splash-skip">轻触任意处展卷</div>
    </div>
  )
}
