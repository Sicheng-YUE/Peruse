import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef, useState, type Ref } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PdfViewer, type PdfViewerHandle } from './PdfViewer'
import { pageOffsets, READING_LINE, readingPosition, resolveCurrentPage, totalHeight } from './pdfLayout'

// ---------- pdfjs 替身 ----------

const PAGE = { width: 612, height: 792 }

interface FakeBehaviour {
  numPages: number
  /** 依次消费：每次 getDocument 的结果 */
  loadResults: Array<'ok' | { name: string; status?: number }>
  failGetPageAt: number | null
  failRenderOf: Set<number>
}

const fake: FakeBehaviour = { numPages: 5, loadResults: [], failGetPageAt: null, failRenderOf: new Set() }
const getDocument = vi.fn()

function makeDoc() {
  return {
    numPages: fake.numPages,
    getPage: async (n: number) => {
      if (fake.failGetPageAt === n) throw Object.assign(new Error('bad page'), { name: 'UnknownErrorException' })
      return {
        getViewport: ({ scale }: { scale: number }) => ({ width: PAGE.width * scale, height: PAGE.height * scale }),
        render: () => ({
          promise: fake.failRenderOf.has(n) ? Promise.reject(new Error('render failed')) : Promise.resolve(),
          cancel: () => {},
        }),
      }
    },
    getOutline: async () => [],
  }
}

vi.mock('./pdfjs', () => ({
  pdfjs: {
    getDocument: (...args: unknown[]) => getDocument(...args),
  },
}))

// ---------- jsdom 没有布局：为滚动容器补上尺寸与滚动 ----------

const VIEW_H = 850
const VIEW_W = 650
const scrollTops = new WeakMap<Element, number>()
const isScroller = (el: Element) => (el as HTMLElement).dataset?.testid === 'pdf-scroll'
const contentHeight = (el: Element) => {
  const inner = el.firstElementChild as HTMLElement | null
  return inner ? Number.parseFloat(inner.style.height) || 0 : 0
}
const saved: Record<string, PropertyDescriptor | undefined> = {}

beforeAll(() => {
  for (const k of ['clientHeight', 'clientWidth', 'scrollHeight', 'scrollTop']) {
    saved[k] = Object.getOwnPropertyDescriptor(Element.prototype, k) ?? Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)
  }
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return isScroller(this) ? VIEW_H : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return isScroller(this) ? VIEW_W : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      return isScroller(this) ? Math.max(VIEW_H, contentHeight(this)) : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() {
      return scrollTops.get(this) ?? 0
    },
    set(v: number) {
      const max = Math.max(0, (this as HTMLElement).scrollHeight - (this as HTMLElement).clientHeight)
      scrollTops.set(this, Math.min(Math.max(0, v), max))
    },
  })
  // 浏览器里滚动被截断到上限：scrollTo 后触发 scroll 事件
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, opts?: ScrollToOptions | number) {
    const top = typeof opts === 'object' ? (opts.top ?? 0) : 0
    const before = this.scrollTop
    this.scrollTop = top
    if (this.scrollTop !== before) this.dispatchEvent(new Event('scroll'))
  } as typeof HTMLElement.prototype.scrollTo
})

afterAll(() => {
  for (const [k, d] of Object.entries(saved)) if (d) Object.defineProperty(HTMLElement.prototype, k, d)
})

beforeEach(() => {
  fake.numPages = 5
  fake.loadResults = []
  fake.failGetPageAt = null
  fake.failRenderOf = new Set()
  getDocument.mockReset()
  getDocument.mockImplementation(() => {
    const r = fake.loadResults.length ? fake.loadResults.shift()! : 'ok'
    const promise = r === 'ok' ? Promise.resolve(makeDoc()) : Promise.reject(Object.assign(new Error(r.name), r))
    promise.catch(() => {})
    return { promise, destroy: async () => {} }
  })
})

async function renderViewer() {
  const ref = createRef<PdfViewerHandle>()
  const onPageChange = vi.fn()
  render(<PdfViewer ref={ref} url="/api/papers/p1/viewer.pdf" onPageChange={onPageChange} />)
  await screen.findAllByRole('img', { name: /第 \d+ 页/ })
  return { ref, onPageChange }
}

const pageBox = () => screen.getByLabelText('页码') as HTMLInputElement
const scroller = () => screen.getByTestId('pdf-scroll')

async function zoomTo50(user: ReturnType<typeof userEvent.setup>) {
  for (let i = 0; i < 12 && !screen.queryByText('50%'); i++) await user.click(screen.getByRole('button', { name: '缩小' }))
  expect(screen.getByText('50%')).toBeInTheDocument()
}

// ---------- 纯函数 ----------

describe('resolveCurrentPage', () => {
  const sizes = Array.from({ length: 5 }, () => PAGE)
  const offs = pageOffsets(sizes, 0.5)
  const content = totalHeight(sizes, 0.5)
  const max = content - VIEW_H

  it('滚到底且无跳页目标 → 末页（旧实现停在倒数第二页）', () => {
    expect(resolveCurrentPage(offs, { scrollTop: max, viewportHeight: VIEW_H, contentHeight: content }, null)).toBe(5)
  })

  it('有跳页目标时以目标页为准（目标被滚动上限截断也一样）', () => {
    const st = { scrollTop: max, viewportHeight: VIEW_H, contentHeight: content }
    expect(resolveCurrentPage(offs, st, { page: 4, scrollTop: max })).toBe(4)
    expect(resolveCurrentPage(offs, st, { page: 5, scrollTop: max })).toBe(5)
  })

  it('内容短于视口 → 第 1 页；中间位置按探测点', () => {
    expect(resolveCurrentPage(offs, { scrollTop: 0, viewportHeight: 5000, contentHeight: content }, null)).toBe(1)
    expect(resolveCurrentPage(offs, { scrollTop: offs[2], viewportHeight: VIEW_H, contentHeight: content }, null)).toBe(3)
  })
})

// ---------- 组件：翻页 / 跳页 / 页码 ----------

describe('PdfViewer 页码与翻页（审计必须改 2、联调 P3）', () => {
  it('50% 缩放下跳到第 5 页：页码为 5，“下一页”禁用', async () => {
    const user = userEvent.setup()
    const { ref } = await renderViewer()
    await zoomTo50(user)
    act(() => ref.current!.scrollToPage(5))
    expect(pageBox().value).toBe('5')
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
  })

  it('50% 缩放下连续点“下一页”能走到第 5 页（滚动已到上限时也更新）', async () => {
    const user = userEvent.setup()
    await renderViewer()
    await zoomTo50(user)
    const next = screen.getByRole('button', { name: '下一页' })
    for (let i = 0; i < 4; i++) await user.click(next)
    expect(pageBox().value).toBe('5')
    expect(next).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '上一页' }))
    expect(pageBox().value).toBe('4')
  })

  it('用户自己滚到底（无跳页目标）→ 末页', async () => {
    const user = userEvent.setup()
    await renderViewer()
    await zoomTo50(user)
    const el = scroller()
    act(() => {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      el.scrollTop = 1e9
      el.dispatchEvent(new Event('scroll'))
    })
    expect(pageBox().value).toBe('5')
  })

  it('跳到位于页面下部的标题：页码以标题所在页为准（P3：不显示下一页）', async () => {
    const { ref, onPageChange } = await renderViewer()
    act(() => ref.current!.scrollToPage(2, 0.9))
    expect(pageBox().value).toBe('2')
    expect(onPageChange).toHaveBeenLastCalledWith(2)
    // 平滑滚动过程中的后续 scroll 事件不会把页码改成 3
    act(() => scroller().dispatchEvent(new Event('scroll')))
    expect(pageBox().value).toBe('2')
  })

  it('跳页后用户滚动会放弃目标、恢复按位置计算', async () => {
    const { ref } = await renderViewer()
    act(() => ref.current!.scrollToPage(2, 0.9))
    const el = scroller()
    act(() => {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    expect(pageBox().value).toBe('1')
  })

  it('文档就绪前的跳页请求在就绪后执行', async () => {
    const ref = createRef<PdfViewerHandle>()
    render(<PdfViewer ref={ref} url="/x.pdf" />)
    // pdfjs 仍在加载：handle 已存在但没有页面布局
    await waitFor(() => expect(ref.current).not.toBeNull())
    act(() => ref.current!.scrollToPage(3))
    await screen.findAllByRole('img', { name: /第 \d+ 页/ })
    await waitFor(() => expect(pageBox().value).toBe('3'))
  })
})

// ---------- 组件：预览失败（审计必须改 3） ----------

describe('PdfViewer 本地 CMap 与标准字体（清理第 9 条）', () => {
  it('getDocument 带同源的 cMapUrl / standardFontDataUrl / wasmUrl / iccUrl，416 回退时也带', async () => {
    fake.loadResults = [{ name: 'ResponseException', status: 416 }, 'ok']
    await renderViewer()
    const origin = window.location.origin
    for (const [opts] of getDocument.mock.calls) {
      expect(opts).toMatchObject({
        cMapUrl: `${origin}/assets/pdfjs/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${origin}/assets/pdfjs/standard_fonts/`,
        wasmUrl: `${origin}/assets/pdfjs/wasm/`,
        iccUrl: `${origin}/assets/pdfjs/iccs/`,
      })
    }
  })
})

describe('PdfViewer 预览失败', () => {
  it('HTTP 416 时自动以整文件方式重取一次', async () => {
    fake.loadResults = [{ name: 'ResponseException', status: 416 }, 'ok']
    await renderViewer()
    expect(getDocument).toHaveBeenCalledTimes(2)
    expect(getDocument.mock.calls[1][0]).toMatchObject({ disableRange: true, disableStream: true })
  })

  it('整文件回退仍 416 → 独立的 Range 错误态，可重新加载', async () => {
    fake.loadResults = [
      { name: 'ResponseException', status: 416 },
      { name: 'ResponseException', status: 416 },
    ]
    const user = userEvent.setup()
    render(<PdfViewer url="/x.pdf" />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveAttribute('data-code', 'VIEWER_RANGE_NOT_SATISFIABLE')
    expect(alert).not.toHaveAttribute('data-code', 'NETWORK_ERROR')
    await user.click(screen.getByRole('button', { name: /重新加载/ }))
    expect(await screen.findAllByRole('img', { name: /第 \d+ 页/ })).toHaveLength(5)
  })

  it('枚举页尺寸时 getPage 失败 → 错误态（不会永久停在加载中）', async () => {
    fake.failGetPageAt = 3
    render(<PdfViewer url="/x.pdf" />)
    expect(await screen.findByTestId('pdf-error')).toBeInTheDocument()
    expect(screen.queryByText(/正在加载原文/)).toBeNull()
  })

  it('加密 PDF → PDF_ENCRYPTED，不提供重试', async () => {
    fake.loadResults = [{ name: 'PasswordException' }]
    render(<PdfViewer url="/x.pdf" />)
    expect(await screen.findByRole('alert')).toHaveAttribute('data-code', 'PDF_ENCRYPTED')
    expect(screen.queryByRole('button', { name: /重新加载/ })).toBeNull()
  })

  it('单页渲染失败 → 该页显示失败与“重试本页”，不是白页', async () => {
    fake.failRenderOf = new Set([1])
    const user = userEvent.setup()
    render(<PdfViewer url="/x.pdf" />)
    expect(await screen.findByText('第 1 页渲染失败')).toBeInTheDocument()
    fake.failRenderOf = new Set()
    await user.click(screen.getByRole('button', { name: '重试本页' }))
    await waitFor(() => expect(screen.queryByText('第 1 页渲染失败')).toBeNull())
  })
})

// ---------- 联调 N1：父组件 setState 不能在 PdfViewer 渲染期间触发 ----------

describe('PdfViewer 通知父组件页码（联调 N1）', () => {
  function Parent({ viewerRef }: { viewerRef: Ref<PdfViewerHandle> }) {
    const [page, setPage] = useState(1)
    return (
      <>
        <output data-testid="parent-page">{page}</output>
        <PdfViewer ref={viewerRef} url="/x.pdf" onPageChange={setPage} />
      </>
    )
  }

  it('翻页、跳页、滚动、缩放时不报 “Cannot update a component while rendering a different component”', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const user = userEvent.setup()
      const ref = createRef<PdfViewerHandle>()
      render(<Parent viewerRef={ref} />)
      await screen.findAllByRole('img', { name: /第 \d+ 页/ })
      await user.click(screen.getByRole('button', { name: '下一页' }))
      act(() => ref.current!.scrollToPage(4))
      const el = scroller()
      act(() => {
        el.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
        el.scrollTop = 0
        el.dispatchEvent(new Event('scroll'))
      })
      await zoomTo50(user)
      act(() => {
        el.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
        el.scrollTop = 1e9
        el.dispatchEvent(new Event('scroll'))
      })
      expect(screen.getByTestId('parent-page')).toHaveTextContent('5')
      const messages = spy.mock.calls.map((c) => c.map(String).join(' '))
      expect(messages.filter((m) => m.includes('Cannot update a component'))).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})

// ---------- 目录抽屉键盘（清理第 8 条） ----------

describe('PdfViewer 目录抽屉键盘与焦点', () => {
  const outline = [
    { id: 'a', title: '1 Intro', level: 1, page: 1 },
    { id: 'b', title: '2 Method', level: 1, page: 3 },
    { id: 'c', title: 'Appendix', level: 1, page: null },
    { id: 'd', title: '3 Results', level: 1, page: 5 },
  ]

  async function open() {
    const user = userEvent.setup()
    render(<PdfViewer url="/x.pdf" outlineFallback={outline} />)
    await screen.findAllByRole('img', { name: /第 \d+ 页/ })
    const toggle = screen.getByRole('button', { name: '目录' })
    await user.click(toggle)
    return { user, toggle, nav: screen.getByRole('navigation', { name: '目录' }) }
  }

  it('打开时焦点进入第一个条目；↑/↓/Home/End 在可跳转条目间移动（跳过无页码项）', async () => {
    const { user } = await open()
    const item = (name: RegExp) => screen.getByRole('button', { name })
    expect(item(/1 Intro/)).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(item(/2 Method/)).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(item(/3 Results/)).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(item(/1 Intro/)).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(item(/3 Results/)).toHaveFocus()
    await user.keyboard('{Home}')
    expect(item(/1 Intro/)).toHaveFocus()
    await user.keyboard('{End}')
    expect(item(/3 Results/)).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(pageBox().value).toBe('5')
    expect(screen.queryByRole('navigation', { name: '目录' })).toBeNull()
  })

  it('Esc 关闭并把焦点还给“目录”按钮', async () => {
    const { user, toggle } = await open()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('navigation', { name: '目录' })).toBeNull()
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('焦点约束：Tab / Shift+Tab 不离开抽屉', async () => {
    const { user, nav } = await open()
    for (let i = 0; i < 6; i++) {
      await user.tab()
      expect(nav.contains(document.activeElement)).toBe(true)
    }
    for (let i = 0; i < 6; i++) {
      await user.tab({ shift: true })
      expect(nav.contains(document.activeElement)).toBe(true)
    }
  })
})

// ---------- 阅读位置（复核必须改 2） ----------

describe('readingPosition', () => {
  const sizes = Array.from({ length: 5 }, () => PAGE)
  const offs = pageOffsets(sizes, 1)
  const content = totalHeight(sizes, 1)

  it('阅读线在视口顶下方 READING_LINE px，换算成页内 y', () => {
    const st = { scrollTop: 0, viewportHeight: VIEW_H, contentHeight: content }
    expect(readingPosition(offs, sizes, 1, st)).toEqual({ page: 1, y: (READING_LINE - offs[0]) / PAGE.height })
    const mid = { ...st, scrollTop: offs[2] + 396 - READING_LINE }
    expect(readingPosition(offs, sizes, 1, mid)).toEqual({ page: 3, y: 0.5 })
  })

  it('滚到底时阅读线取视口底边', () => {
    const st = { scrollTop: content - VIEW_H, viewportHeight: VIEW_H, contentHeight: content }
    expect(readingPosition(offs, sizes, 1, st)).toEqual({ page: 5, y: 1 })
  })
})

describe('PdfViewer 报告阅读位置', () => {
  async function renderWithReading() {
    const ref = createRef<PdfViewerHandle>()
    const onReading = vi.fn()
    render(<PdfViewer ref={ref} url="/x.pdf" onReadingPositionChange={onReading} />)
    await screen.findAllByRole('img', { name: /第 \d+ 页/ })
    await waitFor(() => expect(onReading).toHaveBeenCalled())
    return { ref, onReading }
  }
  const last = (f: ReturnType<typeof vi.fn>) => f.mock.lastCall![0]

  it('跳到标题：先 following=false，平滑滚动到达后恢复 following=true，阅读位置落在该标题处', async () => {
    const { ref, onReading } = await renderWithReading()
    expect(last(onReading)).toMatchObject({ page: 1, following: true })
    onReading.mockClear()
    act(() => ref.current!.scrollToPage(2, 0.5))
    const calls = onReading.mock.calls.map((c) => c[0])
    expect(calls[0]).toMatchObject({ following: false })
    const end = calls.at(-1)
    expect(end).toMatchObject({ page: 2, following: true })
    expect(end.y).toBeGreaterThanOrEqual(0.5)
    expect(end.y).toBeLessThan(0.5 + 10 / (PAGE.height * 0.9))
  })

  it('目标被滚动上限截断时保持 following=false，直到用户自己滚动', async () => {
    const { ref, onReading } = await renderWithReading()
    act(() => ref.current!.scrollToPage(5, 0.9))
    expect(last(onReading)).toMatchObject({ following: false })
    act(() => scroller().dispatchEvent(new Event('scroll')))
    expect(last(onReading)).toMatchObject({ following: false })
    act(() => scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true })))
    expect(last(onReading)).toMatchObject({ following: true })
  })

  it('用户滚动时按阅读线报告页内位置', async () => {
    const { onReading } = await renderWithReading()
    const el = scroller()
    act(() => {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      el.scrollTop = 1200
      el.dispatchEvent(new Event('scroll'))
    })
    const pos = last(onReading)
    expect(pos.following).toBe(true)
    expect(pos.page).toBe(2)
    expect(pos.y).toBeGreaterThan(0)
    expect(pos.y).toBeLessThan(1)
  })
})

describe('PdfViewer 原文控件跳页通知父组件（复验 2b）', () => {
  it('页码输入回车、上一页/下一页、PDF 目录条目都调用 onViewerNavigate；父组件经 ref 发起的章节跳转不调用', async () => {
    const user = userEvent.setup()
    const ref = createRef<PdfViewerHandle>()
    const onNav = vi.fn()
    render(
      <PdfViewer ref={ref} url="/x.pdf" onViewerNavigate={onNav} outlineFallback={[{ id: 'a', title: '2 Method', level: 1, page: 3 }]} />,
    )
    await screen.findAllByRole('img', { name: /第 \d+ 页/ })
    act(() => ref.current!.scrollToPage(2))
    expect(onNav).not.toHaveBeenCalled()
    await user.clear(pageBox())
    await user.type(pageBox(), '4{Enter}')
    expect(onNav).toHaveBeenCalledTimes(1)
    expect(pageBox().value).toBe('4')
    await user.click(screen.getByRole('button', { name: '上一页' }))
    expect(onNav).toHaveBeenCalledTimes(2)
    await user.click(screen.getByRole('button', { name: '下一页' }))
    expect(onNav).toHaveBeenCalledTimes(3)
    await user.click(screen.getByRole('button', { name: '目录' }))
    await user.click(screen.getByRole('button', { name: /2 Method/ }))
    expect(onNav).toHaveBeenCalledTimes(4)
  })
})

// ---------- CMap 等资源加载失败（复核必须改 9） ----------

describe('PdfViewer 原文资源加载失败', () => {
  type Factory = new (o: object) => { fetch: (a: { kind: string; filename: string }) => Promise<Uint8Array> }
  const factoryOf = (call = 0) => {
    const opts = getDocument.mock.calls[call][0]
    return { opts, inst: new (opts.BinaryDataFactory as Factory)(opts) }
  }

  it('CMap 返回 404：显示可读的资源错误与“重新加载原文”，重试后重新加载并清除提示', async () => {
    const realFetch = globalThis.fetch
    const f = vi.fn(async () => new Response('', { status: 404 }))
    globalThis.fetch = f as unknown as typeof fetch
    try {
      const user = userEvent.setup()
      await renderViewer()
      const { opts, inst } = factoryOf()
      expect(opts.useWorkerFetch).toBe(false)
      await act(async () => {
        await expect(inst.fetch({ kind: 'cMapUrl', filename: 'UniGB-UCS2-H.bcmap' })).rejects.toThrow()
      })
      expect(f).toHaveBeenCalledWith(`${window.location.origin}/assets/pdfjs/cmaps/UniGB-UCS2-H.bcmap`)
      const alert = await screen.findByTestId('pdf-resource-error')
      expect(alert).toHaveTextContent('CMap')
      expect(alert).toHaveTextContent('UniGB-UCS2-H.bcmap')
      expect(alert).toHaveTextContent('HTTP 404')
      const calls = getDocument.mock.calls.length
      await user.click(screen.getByRole('button', { name: /重新加载原文/ }))
      await waitFor(() => expect(getDocument.mock.calls.length).toBeGreaterThan(calls))
      await screen.findAllByRole('img', { name: /第 \d+ 页/ })
      expect(screen.queryByTestId('pdf-resource-error')).toBeNull()
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('资源正常：返回字节，不显示提示', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as unknown as typeof fetch
    try {
      await renderViewer()
      const { inst } = factoryOf()
      let bytes: Uint8Array | null = null
      await act(async () => {
        bytes = await inst.fetch({ kind: 'standardFontDataUrl', filename: 'FoxitSerif.pfb' })
      })
      expect(Array.from(bytes!)).toEqual([1, 2, 3])
      expect(screen.queryByTestId('pdf-resource-error')).toBeNull()
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
