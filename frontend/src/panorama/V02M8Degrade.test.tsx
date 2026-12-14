import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { Figure, Table } from '../api/v02Types'
import { TableGridView } from '../deepread/TableGridView'
import { PanoramaPage } from '../pages/PanoramaPage'
import { clearPerfSamples, getPerfSamples, perfStart } from '../lib/perf'
import { FigureHero } from './FigureHero'

const crop = { url: '/crops/fig1.png', width: 800, height: 400 } as never

function figure(over: Partial<Figure> = {}): Figure {
  return {
    figure_id: 'fig-1',
    number: '1',
    label: 'Figure 1',
    caption: 'Figure 1: The Transformer model architecture.',
    caption_block_id: null,
    block_ids: [],
    page: 3,
    bbox: null,
    label_block_ids: [],
    mention_block_ids: [],
    crop,
    hero_score: 1,
    ...over,
  }
}

describe('§6.2 降级矩阵：裁图失败 / 无坐标', () => {
  const base = {
    equations: [],
    hotspotsState: 'missing' as const,
    hotspotsContent: undefined,
    onDrillDown: vi.fn(),
    onNotify: vi.fn(),
  }

  it('裁图地址加载失败：改为图注文字 + 「在 PDF 中查看 p.N」，不留破图', async () => {
    const user = userEvent.setup()
    const onOpenPdfPage = vi.fn()
    render(<FigureHero {...base} figure={figure()} onOpenPdfPage={onOpenPdfPage} />)
    const img = screen.getByTestId('figure-hero-img')
    fireEvent.error(img)
    expect(screen.queryByTestId('figure-hero-img')).toBeNull()
    const fallback = screen.getByTestId('figure-no-crop')
    expect(fallback).toHaveTextContent('Figure 1: The Transformer model architecture.')
    expect(fallback).toHaveTextContent('裁图加载失败')
    const btn = screen.getAllByRole('button', { name: /在 PDF 中查看 p\.3/ })[0]
    await user.click(btn)
    expect(onOpenPdfPage).toHaveBeenCalledWith(3)
  })

  it('没有裁图（DOCX / 无坐标）同样显示图注与「在 PDF 中查看」', () => {
    render(<FigureHero {...base} figure={figure({ crop: null })} onOpenPdfPage={() => {}} />)
    expect(screen.getByTestId('figure-no-crop')).toHaveTextContent('The Transformer model architecture')
    expect(screen.getAllByRole('button', { name: /在 PDF 中查看 p\.3/ }).length).toBeGreaterThan(0)
  })
})

describe('§6.1 首个可读画面：终点是原图实际加载完成', () => {
  it('图像 load 之前不结束打点；load 后记录一次样本，加载失败也结束（改显示图注）', async () => {
    clearPerfSamples()
    perfStart('first-readable')
    render(<FigureHero figure={figure()} equations={[]} hotspotsState="missing" hotspotsContent={undefined} onDrillDown={vi.fn()} onNotify={vi.fn()} />)
    await new Promise((r) => setTimeout(r, 60))
    expect(getPerfSamples().filter((s) => s.name === 'first-readable')).toHaveLength(0)
    fireEvent.load(screen.getByTestId('figure-hero-img'))
    await vi.waitFor(() => expect(getPerfSamples().filter((s) => s.name === 'first-readable')).toHaveLength(1))
    expect(getPerfSamples()[0].cache).not.toBeNull()
  })
})

describe('§6.2 降级矩阵：表格结构识别失败', () => {
  const table: Table = {
    table_id: 'tab-2',
    number: '2',
    label: 'Table 2',
    caption: 'The Transformer achieves better BLEU scores.',
    block_id: 'b-tab-2',
    page: 8,
    bbox: null,
    crop: null,
    grid: null,
  }

  it('无单元格网格：说明单元格证据不可用，给出图注与「在 PDF 中查看 p.N」', async () => {
    const user = userEvent.setup()
    const onOpenPdfPage = vi.fn()
    render(<TableGridView table={table} onOpenPdfPage={onOpenPdfPage} />)
    const box = screen.getByTestId('table-no-grid')
    expect(box).toHaveTextContent('表格结构未能识别，该表的单元格证据不可用')
    expect(box).toHaveTextContent('Table 2: The Transformer achieves better BLEU scores.')
    await user.click(screen.getByRole('button', { name: '在 PDF 中查看 p.8' }))
    expect(onOpenPdfPage).toHaveBeenCalledWith(8)
  })

  it('表格裁图加载失败时同样退到图注 + PDF 入口', () => {
    render(<TableGridView table={{ ...table, crop }} onOpenPdfPage={() => {}} />)
    fireEvent.error(screen.getByRole('img'))
    expect(screen.getByText('裁图加载失败')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '在 PDF 中查看 p.8' })).toBeInTheDocument()
  })
})

describe('§6.2 降级矩阵：解析失败', () => {
  it('全景页：解析失败显示「论文解析失败」、PDF 原版入口与「重试解析」', async () => {
    const user = userEvent.setup()
    const onRetryParse = vi.fn()
    const onOpenPdfPage = vi.fn()
    render(
      <PanoramaPage
        paper={{ id: 'p1', status: 'failed', viewer_ready: true, task_id: 't1', metadata: { title: 'T' } } as never}
        doc={null}
        structure={null}
        cardsView={null}
        egressPlan={null}
        error={{ code: 'DOC_NOT_READY', message: '论文还没有解析完成。', retryable: true }}
        onRetryParse={onRetryParse}
        onOpenPdfPage={onOpenPdfPage}
        onRetryLoad={() => {}}
        onNotify={() => {}}
        onDrillDown={() => {}}
        onOpenSettings={() => {}}
        onOpenProfile={() => {}}
        onRetryCard={() => {}}
        onBackToShelf={() => {}}
      />,
    )
    expect(screen.getByTestId('panorama-error')).toHaveTextContent('论文解析失败')
    await user.click(screen.getByRole('button', { name: '先在 PDF 原版中阅读' }))
    expect(onOpenPdfPage).toHaveBeenCalledWith(1)
    await user.click(screen.getByRole('button', { name: /重试解析/ }))
    expect(onRetryParse).toHaveBeenCalledTimes(1)
  })
})
