/**
 * 性能打点（v0.2 规格 §6.1 / M8）。
 *
 * 用 `performance.mark/measure` 记录前端可测指标，名称一律 `xw:*`：
 *   xw:first-readable        点书架卡片 / 刷新 → 全景页原图与骨架（或精读页首屏原文）可见
 *   xw:jump                  点出处芯片 → 目标高亮可见
 *   xw:view-switch           全景 ↔ 精读
 *   xw:resume                刷新 → 回到上次 block 并可交互
 *   xw:selection-first-char  点浮条动作 → 气泡首个字符
 *
 * 打点本身在所有构建中都开着（开销可忽略，生产构建可在 DevTools 的 Performance 面板里读到同名测量）；
 * 「性能面板」（⌘K）只在开发构建显示，读的是这里的最近样本。
 * 只在内存里保存数值与少量标签，不记录论文标题、正文或选区文本。
 */

export type PerfName =
  | 'app-start'
  | 'first-readable'
  | 'import-first-page'
  | 'first-card-field'
  | 'all-source-cards'
  | 'jump'
  | 'view-switch'
  | 'resume'
  | 'selection-first-char'

/** 「冷」与「缓存命中」分开统计（规格 §6.1）；由调用点经 detail.cache 给出 */
export type PerfCache = 'warm' | 'cold'

export const PERF_LABELS: Record<PerfName, string> = {
  'app-start': '应用启动到书架可交互',
  'import-first-page': '新导入到 PDF 首页可见',
  'first-card-field': '首张卡片首字段',
  'all-source-cards': '全部 source 卡片 ready',
  'first-readable': '首个可读画面',
  jump: '出处跳转',
  'view-switch': '视图切换',
  resume: '恢复阅读位置',
  'selection-first-char': '划词首字',
}

/** 规格 §6.1 的 p95 目标（毫秒，缓存命中 / 冷） */
/** 规格 §6.1 中某一列为「—」的指标：该列无目标（null） */
export const PERF_TARGETS: Record<PerfName, { warm: number | null; cold: number | null }> = {
  'app-start': { warm: 3000, cold: 6000 },
  'import-first-page': { warm: null, cold: 2000 },
  'first-card-field': { warm: 300, cold: 15000 },
  'all-source-cards': { warm: 500, cold: 90000 },
  'first-readable': { warm: 800, cold: 1500 },
  jump: { warm: 300, cold: 800 },
  'view-switch': { warm: 200, cold: 500 },
  resume: { warm: 1200, cold: null },
  'selection-first-char': { warm: null, cold: 8000 },
}

export type PerfDetail = Record<string, string | number | boolean>

export interface PerfSample {
  seq: number
  name: PerfName
  ms: number
  /** 结束时刻（performance.now()） */
  at: number
  /** 冷 / 缓存命中；调用点没有给出时为 null（面板归入「未分类」） */
  cache: PerfCache | null
  detail?: PerfDetail
}

const MAX_SAMPLES = 200
const PANEL_SAMPLES = 20

interface Pending {
  start: number
  mark: string | null
  detail?: PerfDetail
}

const pending = new Map<PerfName, Pending>()
const samples: PerfSample[] = []
const listeners = new Set<() => void>()
let seq = 0
let snapshot: readonly PerfSample[] = []

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function canMark(): boolean {
  return typeof performance !== 'undefined' && typeof performance.mark === 'function' && typeof performance.measure === 'function'
}

function notify() {
  snapshot = samples.slice(-MAX_SAMPLES)
  for (const l of listeners) l()
}

/**
 * 开始计时。同名指标重复开始时以最后一次为准（用户连点时只量最近一次）。
 * `from` 可显式给出起点（如整页刷新时用 0，即导航起点）。
 */
export function perfStart(name: PerfName, opts: { from?: number; detail?: PerfDetail } = {}): void {
  const start = opts.from ?? now()
  const prev = pending.get(name)
  if (prev?.mark && canMark()) performance.clearMarks(prev.mark)
  let mark: string | null = null
  if (canMark() && opts.from === undefined) {
    mark = `xw:${name}:start:${++seq}`
    try {
      performance.mark(mark)
    } catch {
      mark = null
    }
  }
  pending.set(name, { start, mark, detail: opts.detail })
}

export function perfIsPending(name: PerfName): boolean {
  return pending.has(name)
}

/** 放弃一次计时（目标没有出现、用户取消、出错）。 */
export function perfCancel(name: PerfName): void {
  const p = pending.get(name)
  if (!p) return
  if (p.mark && canMark()) performance.clearMarks(p.mark)
  pending.delete(name)
}

/** 结束计时并记录一次样本；没有对应的开始时什么也不做，返回 null。 */
export function perfEnd(name: PerfName, detail?: PerfDetail): PerfSample | null {
  const p = pending.get(name)
  if (!p) return null
  pending.delete(name)
  const end = now()
  const ms = Math.max(0, end - p.start)
  const merged = p.detail || detail ? { ...p.detail, ...detail } : undefined
  if (canMark()) {
    try {
      if (p.mark) {
        performance.measure(`xw:${name}`, { start: p.mark, end, detail: merged })
        performance.clearMarks(p.mark)
      } else {
        performance.measure(`xw:${name}`, { start: p.start, end, detail: merged })
      }
    } catch {
      /* 老浏览器不支持 options 形式：样本照常记录 */
    }
  }
  const cacheTag = merged?.cache
  const cache: PerfCache | null = cacheTag === 'warm' || cacheTag === 'cold' ? cacheTag : null
  const sample: PerfSample = { seq: ++seq, name, ms, at: end, cache, ...(merged ? { detail: merged } : {}) }
  samples.push(sample)
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES)
  notify()
  return sample
}

/** 在下一次绘制之后结束计时（两层 rAF：第一层在绘制前，第二层在绘制后）。 */
export function perfEndAfterPaint(name: PerfName, detail?: PerfDetail): () => void {
  if (!perfIsPending(name)) return () => {}
  if (typeof requestAnimationFrame !== 'function') {
    perfEnd(name, detail)
    return () => {}
  }
  let raf2 = 0
  const raf1 = requestAnimationFrame(() => {
    raf2 = requestAnimationFrame(() => {
      perfEnd(name, detail)
    })
  })
  return () => {
    cancelAnimationFrame(raf1)
    if (raf2) cancelAnimationFrame(raf2)
  }
}

export function getPerfSamples(): readonly PerfSample[] {
  return snapshot
}

/** 面板显示用：最近 20 次，新的在前。 */
export function recentPerfSamples(limit = PANEL_SAMPLES): PerfSample[] {
  return snapshot.slice(-limit).reverse()
}

export function subscribePerf(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function clearPerfSamples(): void {
  samples.length = 0
  pending.clear()
  notify()
}

/** 最近样本中某指标的 p95（最近邻法）；没有样本返回 null。 */
export function perfP95(name: PerfName, from: readonly PerfSample[] = snapshot, cache?: PerfCache | null): number | null {
  const xs = from
    .filter((s) => s.name === name && (cache === undefined || s.cache === cache))
    .map((s) => s.ms)
    .sort((a, b) => a - b)
  if (xs.length === 0) return null
  return xs[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)]
}

/** 开发构建才提供「性能面板」；生产构建这个开关恒为 false，整个面板会被摇树移除。 */
export const PERF_PANEL_ENABLED: boolean = import.meta.env.DEV

/**
 * 由资源计时判断一组资源是否来自 HTTP 缓存：`transferSize === 0 && decodedBodySize > 0` 为缓存命中。
 * 没有匹配的资源（例如纯文本视图没有裁图）按缓存命中处理。
 */
export function perfCacheOfResources(match: (url: string) => boolean): PerfCache {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return 'cold'
  const hits = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((e) => match(e.name))
  if (hits.length === 0) return 'warm'
  return hits.every((e) => e.transferSize === 0 && e.decodedBodySize > 0) ? 'warm' : 'cold'
}

/** 应用启动：导航入口文档与脚本是否来自缓存 */
export function perfCacheOfNavigation(): PerfCache {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return 'cold'
  const nav = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  const scripts = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((e) => e.initiatorType === 'script' || e.name.endsWith('.js'))
  const cached = (e: PerformanceResourceTiming | PerformanceNavigationTiming) => e.transferSize === 0 && e.decodedBodySize > 0
  if (scripts.length > 0) return scripts.every(cached) ? 'warm' : 'cold'
  return nav[0] && cached(nav[0]) ? 'warm' : 'cold'
}
