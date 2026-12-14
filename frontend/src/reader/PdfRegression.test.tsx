/**
 * 从已删除的 reader/F3Linkage.test.tsx 迁移的保留功能回归测试（M8 审计建议改 1）：
 * PdfViewer 的 bbox 高亮与自动消失、pdf.js 文本层原生选区/复制、浮条关闭路径、PDF 外选区保护、390px 浮条定位。
 * 浮条已换成精读使用的 v0.2 四动作浮条（`v02Actions`，data-testid=selection-toolbar-v2）。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { computeFloatingToolbarPosition } from '../deepread/textSelection'
import { BBOX_FLASH_MS, PdfViewer, type PdfViewerHandle } from './PdfViewer'
import { computeToolbarTop } from './selection'

const PAGE = { width: 600, height: 800 }

vi.mock('./pdfjs', () => ({
  pdfjs: {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 5,
        getPage: async (n: number) => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: PAGE.width * scale, height: PAGE.height * scale }),
          render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
          getTextContent: async () => ({ items: [{ str: `Sample text on page ${n} for selection and copy.` }] }),
        }),
        getOutline: async () => [],
      }),
      destroy: async () => {},
    }),
    TextLayer: class FakeTextLayer {
      private container: HTMLElement
      private source: { items: Array<{ str: string }> }
      constructor({ textContentSource, container }: { textContentSource: { items: Array<{ str: string }> }; container: HTMLElement }) {
        this.source = textContentSource
        this.container = container
      }
      async render() {
        for (const it of this.source.items) {
          const span = document.createElement('span')
          span.textContent = it.str
          this.container.appendChild(span)
        }
      }
      cancel() {}
    },
  },
}))

const saved: Record<string, PropertyDescriptor | undefined> = {}
const isScroller = (el: Element) => (el as HTMLElement).dataset?.testid === 'pdf-scroll'

beforeAll(() => {
  for (const k of ['clientHeight', 'clientWidth']) saved[k] = Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return isScroller(this) ? 850 : 0 } })
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return isScroller(this) ? 650 : 0 } })
  HTMLElement.prototype.scrollTo = vi.fn()
})
afterAll(() => {
  for (const [k, d] of Object.entries(saved)) if (d) Object.defineProperty(HTMLElement.prototype, k, d)
})
afterEach(() => {
  vi.useRealTimers()
  window.getSelection()?.removeAllRanges()
})

const URL = '/api/papers/p1/viewer.pdf'

async function firstSpan() {
  const layer = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-page-text-layer="1"]')
    expect(el?.textContent).toContain('Sample text on page 1')
    return el!
  })
  return layer.querySelector('span')!
}

function selectSpan(span: HTMLElement) {
  const range = document.createRange()
  range.selectNodeContents(span)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
  fireEvent.mouseUp(screen.getByTestId('pdf-scroll'))
}

describe('PdfViewer：bbox 高亮与文本层（迁移自 F3Linkage）', () => {
  it('highlightBbox 在对应页渲染 bbox 高亮，并在 1.5 秒后自动消失', async () => {
    vi.useFakeTimers()
    const ref = createRef<PdfViewerHandle>()
    render(<PdfViewer ref={ref} url={URL} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      ref.current!.highlightBbox!(1, [0.1, 0.2, 0.8, 0.25])
    })
    const hl = screen.getByTestId('pdf-bbox-highlight')
    expect(hl).toHaveAttribute('data-highlight-page', '1')
    expect([hl.style.left, hl.style.top, hl.style.width, hl.style.height]).toEqual(['10%', '20%', '70%', '5%'])
    act(() => {
      vi.advanceTimersByTime(BBOX_FLASH_MS + 10)
    })
    expect(screen.queryByTestId('pdf-bbox-highlight')).not.toBeInTheDocument()
  })

  it('文本层不被 KaTeX 篡改，原生选择与 copy 不受阻止；选中文字出现 v0.2 浮条并带页码与原文', async () => {
    const onAction = vi.fn()
    render(<PdfViewer url={URL} v02Actions onSelectionAction={onAction} />)
    const span = await firstSpan()
    expect(span.closest('[data-page-text-layer="1"]')!.querySelector('.katex')).toBeNull()
    const copyEv = new Event('copy', { bubbles: true, cancelable: true })
    span.dispatchEvent(copyEv)
    expect(copyEv.defaultPrevented).toBe(false)

    selectSpan(span)
    expect(await screen.findByTestId('selection-toolbar-v2')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByTestId('sel-v2-explain'))
    expect(onAction).toHaveBeenCalledWith('explain', expect.objectContaining({ page: 1, text: 'Sample text on page 1 for selection and copy.' }))
  })

  it('浮条关闭路径：点外部控件立即关闭；PDF 滚动区按 Escape 后不被 keyUp / 点滚动条复开，直到选区真正变化', async () => {
    render(
      <div>
        <button type="button" data-testid="outside-control">右侧标签</button>
        <PdfViewer url={URL} v02Actions onSelectionAction={vi.fn()} />
      </div>,
    )
    const span1 = await firstSpan()
    const scroller = screen.getByTestId('pdf-scroll')

    selectSpan(span1)
    expect(await screen.findByTestId('selection-toolbar-v2')).toBeInTheDocument()
    fireEvent.pointerDown(screen.getByTestId('outside-control'))
    expect(screen.queryByTestId('selection-toolbar-v2')).not.toBeInTheDocument()
    expect(window.getSelection()?.rangeCount ?? 0).toBe(0)

    fireEvent.pointerDown(scroller)
    selectSpan(span1)
    expect(await screen.findByTestId('selection-toolbar-v2')).toBeInTheDocument()
    fireEvent.keyDown(scroller, { key: 'Escape' })
    fireEvent.keyUp(scroller, { key: 'Escape' })
    expect(screen.queryByTestId('selection-toolbar-v2')).not.toBeInTheDocument()
    expect(window.getSelection()?.rangeCount ?? 0).toBe(0)
    fireEvent.keyUp(scroller, { key: 'Shift' })
    fireEvent.pointerDown(scroller)
    fireEvent.mouseUp(scroller)
    expect(screen.queryByTestId('selection-toolbar-v2')).not.toBeInTheDocument()

    selectSpan(document.querySelector<HTMLElement>('[data-page-text-layer="2"] span')!)
    expect(await screen.findByTestId('selection-toolbar-v2')).toBeInTheDocument()
  })

  it('关闭浮条时保留 PDF 以外的文本选区与输入框选区', async () => {
    render(
      <div>
        <p data-testid="external-text">右侧回答文字</p>
        <input aria-label="提问" defaultValue="测试输入选区" />
        <PdfViewer url={URL} v02Actions onSelectionAction={vi.fn()} />
      </div>,
    )
    await firstSpan()
    const text = screen.getByTestId('external-text')
    const range = document.createRange()
    range.selectNodeContents(text)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    fireEvent.pointerDown(text)
    fireEvent.keyDown(text, { key: 'Escape' })
    expect(sel.toString()).toBe('右侧回答文字')
    const input = screen.getByRole('textbox', { name: '提问' }) as HTMLInputElement
    input.focus()
    input.setSelectionRange(1, 4)
    fireEvent.pointerDown(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4])
  })
})

describe('浮条定位（迁移自 F3Linkage）', () => {
  it('computeToolbarTop：桌面不压选区；390px 高浮条靠底翻转、靠顶翻到下方，极矮容器仍钳位', () => {
    const desktop = computeToolbarTop({ top: 200, bottom: 220, containerHeight: 800 }, 72)
    expect(desktop).toBe(120)
    expect(desktop + 72).toBeLessThanOrEqual(200 - 8)
    const bottom = computeToolbarTop({ top: 520, bottom: 540, containerHeight: 600 }, 208)
    expect(bottom).toBe(304)
    expect(bottom + 208).toBeLessThanOrEqual(520 - 8)
    const top = computeToolbarTop({ top: 40, bottom: 60, containerHeight: 600 }, 208)
    expect(top).toBe(68)
    expect(top + 208).toBeLessThanOrEqual(600 - 8)
    const tight = computeToolbarTop({ top: 100, bottom: 120, containerHeight: 300 }, 208)
    expect(tight).toBeGreaterThanOrEqual(8)
    expect(tight + 208).toBeLessThanOrEqual(300 - 8)
  })

  it('computeFloatingToolbarPosition（v0.2 浮条）：390×844 下靠底选区翻到上方、靠顶选区翻到下方，都不出视口、不压选区', () => {
    const vw = 390
    const vh = 844
    const nearBottom = computeFloatingToolbarPosition({ top: 780, bottom: 800, centerX: 150, right: 200 }, 240, 120, vw, vh)
    expect(nearBottom.placement).toBe('above')
    expect(nearBottom.top + 120).toBeLessThanOrEqual(780 - 8)
    expect(nearBottom.left).toBeGreaterThanOrEqual(0)
    expect(nearBottom.left + 240).toBeLessThanOrEqual(vw)
    const nearTop = computeFloatingToolbarPosition({ top: 70, bottom: 90, centerX: 150, right: 200 }, 240, 120, vw, vh)
    expect(nearTop.placement).toBe('below')
    expect(nearTop.top).toBeGreaterThanOrEqual(90 + 8)
    expect(nearTop.top + 120).toBeLessThanOrEqual(vh - 8)
  })
})
