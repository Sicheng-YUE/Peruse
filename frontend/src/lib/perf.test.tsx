import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandPalette } from '../components/CommandPalette'
import { PerfPanel } from '../components/PerfPanel'
import { ThemeProvider } from '../theme/ThemeProvider'
import {
  clearPerfSamples,
  perfCancel,
  perfEnd,
  perfEndAfterPaint,
  perfIsPending,
  perfP95,
  perfStart,
  recentPerfSamples,
} from './perf'

beforeEach(() => {
  clearPerfSamples()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('性能打点 xw:*', () => {
  it('start/end 记录一次样本，并在 performance 时间线写入 xw:<name> 测量', () => {
    const measure = vi.spyOn(performance, 'measure')
    perfStart('view-switch', { detail: { to: 'read' } })
    expect(perfIsPending('view-switch')).toBe(true)
    const s = perfEnd('view-switch')
    expect(s?.name).toBe('view-switch')
    expect(s?.ms).toBeGreaterThanOrEqual(0)
    expect(s?.detail).toEqual({ to: 'read' })
    expect(perfIsPending('view-switch')).toBe(false)
    if (typeof performance.mark === 'function') {
      expect(measure).toHaveBeenCalledWith('xw:view-switch', expect.anything())
    }
  })

  it('没有开始就结束：什么也不记；cancel 丢弃进行中的计时', () => {
    expect(perfEnd('jump')).toBeNull()
    perfStart('jump')
    perfCancel('jump')
    expect(perfEnd('jump')).toBeNull()
    expect(recentPerfSamples()).toEqual([])
  })

  it('同名重复开始以最后一次为准；from 可指定起点（整页刷新用 0）', () => {
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValue(1000)
    perfStart('resume', { from: 0 })
    now.mockReturnValue(1500)
    expect(perfEnd('resume')?.ms).toBe(1500)
    now.mockReturnValue(2000)
    perfStart('jump')
    now.mockReturnValue(2100)
    perfStart('jump')
    now.mockReturnValue(2160)
    expect(perfEnd('jump')?.ms).toBe(60)
  })

  it('最近样本新的在前，面板只取 20 次；p95 用最近邻法', () => {
    const now = vi.spyOn(performance, 'now')
    for (let i = 1; i <= 25; i++) {
      now.mockReturnValue(0)
      perfStart('jump')
      now.mockReturnValue(i * 10)
      perfEnd('jump')
    }
    const recent = recentPerfSamples()
    expect(recent).toHaveLength(20)
    expect(recent[0].ms).toBe(250)
    expect(perfP95('jump')).toBe(240)
    expect(perfP95('resume')).toBeNull()
  })

  it('perfEndAfterPaint 在两层 rAF 之后结束，可被取消', () => {
    vi.useFakeTimers()
    perfStart('first-readable')
    const stop = perfEndAfterPaint('first-readable', { view: 'panorama' })
    expect(perfIsPending('first-readable')).toBe(true)
    vi.advanceTimersByTime(100)
    expect(perfIsPending('first-readable')).toBe(false)
    expect(recentPerfSamples()[0].detail).toEqual({ view: 'panorama' })

    perfStart('jump')
    const stop2 = perfEndAfterPaint('jump')
    stop2()
    vi.advanceTimersByTime(100)
    expect(perfIsPending('jump')).toBe(true)
    stop()
  })
})

describe('性能面板', () => {
  it('显示最近打点与各指标 p95，可清空；只含数值与标签', async () => {
    perfStart('jump', { detail: { mode: 'text' } })
    perfEnd('jump')
    const user = userEvent.setup()
    render(<PerfPanel open onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: '性能面板' })).toBeInTheDocument()
    const list = screen.getByRole('list', { name: '最近 20 次打点' })
    expect(list).toHaveTextContent('出处跳转')
    expect(list).toHaveTextContent('mode=text')
    await user.click(screen.getByRole('button', { name: '清空' }))
    expect(screen.getByText(/还没有打点/)).toBeInTheDocument()
  })

  it('新样本到达时面板实时更新', () => {
    render(<PerfPanel open onClose={() => {}} />)
    expect(screen.getByText(/还没有打点/)).toBeInTheDocument()
    act(() => {
      perfStart('view-switch')
      perfEnd('view-switch')
    })
    expect(screen.getByRole('list', { name: '最近 20 次打点' })).toHaveTextContent('视图切换')
  })
})

describe('§6.1 冷 / 缓存命中分开统计，新增指标', () => {
  it('p95 按冷热分开；面板分行显示并给出各自目标', () => {
    for (const [ms, cache] of [[100, 'warm'], [200, 'warm'], [5000, 'cold']] as const) {
      perfStart('first-card-field', { from: performance.now() - ms })
      perfEnd('first-card-field', { cache })
    }
    expect(perfP95('first-card-field', undefined, 'warm')!).toBeGreaterThanOrEqual(100)
    expect(perfP95('first-card-field', undefined, 'warm')!).toBeLessThan(1000)
    expect(perfP95('first-card-field', undefined, 'cold')!).toBeGreaterThanOrEqual(5000)
    render(<PerfPanel open onClose={() => {}} />)
    const table = screen.getByRole('table', { name: '各指标 p95' })
    expect(within(table).getAllByRole('row').filter((r) => r.textContent?.includes('首张卡片首字段'))).toHaveLength(2)
    expect(table).toHaveTextContent('≤ 300 ms')
    expect(table).toHaveTextContent('≤ 15.00 s')
    for (const label of ['应用启动到书架可交互', '新导入到 PDF 首页可见', '全部 source 卡片 ready']) {
      expect(table).toHaveTextContent(label)
    }
  })
})

describe('⌘K「性能面板」只在开发构建出现', () => {
  const base = {
    open: true,
    onClose: () => {},
    onNavigateBookshelf: () => {},
    onNavigatePanorama: () => {},
    onNavigateDeepRead: () => {},
    onNavigateProfile: () => {},
    onOpenSettings: () => {},
  }

  it('传入 onOpenPerfPanel 时列出并可执行；不传（生产构建）则没有这一项', async () => {
    const onOpenPerfPanel = vi.fn()
    const user = userEvent.setup()
    const { rerender } = render(
      <ThemeProvider>
        <CommandPalette {...base} onOpenPerfPanel={onOpenPerfPanel} />
      </ThemeProvider>,
    )
    await user.click(screen.getByRole('option', { name: /性能面板/ }))
    expect(onOpenPerfPanel).toHaveBeenCalledTimes(1)
    rerender(
      <ThemeProvider>
        <CommandPalette {...base} />
      </ThemeProvider>,
    )
    expect(screen.queryByRole('option', { name: /性能面板/ })).toBeNull()
  })

  it('生产构建（import.meta.env.DEV=false）下面板开关为 false', async () => {
    vi.resetModules()
    vi.stubEnv('DEV', false)
    const mod = await import('./perf')
    expect(mod.PERF_PANEL_ENABLED).toBe(false)
    vi.unstubAllEnvs()
  })
})
