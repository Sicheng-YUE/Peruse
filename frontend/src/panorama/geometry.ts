import type { BBox } from '../api/types'
import type { ClaimComparison, Structure, Table } from '../api/v02Types'

export interface NormalizedCssBox {
  left: string
  top: string
  width: string
  height: string
  leftPct: number
  topPct: number
  widthPct: number
  heightPct: number
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

/**
 * 热区归一化坐标（相对 Figure.crop.region，[0, 1]）线性映射到 CSS 百分比（api-v02 §4）。
 */
export function mapNormalizedRegionToCss(region: BBox): NormalizedCssBox {
  const x0 = clamp01(region[0])
  const y0 = clamp01(region[1])
  const x1 = clamp01(Math.max(x0, region[2]))
  const y1 = clamp01(Math.max(y0, region[3]))
  const leftPct = x0 * 100
  const topPct = y0 * 100
  const widthPct = (x1 - x0) * 100
  const heightPct = (y1 - y0) * 100
  return {
    left: `${leftPct}%`,
    top: `${topPct}%`,
    width: `${widthPct}%`,
    height: `${heightPct}%`,
    leftPct,
    topPct,
    widthPct,
    heightPct,
  }
}

const CELL_ID_RE = /^(.+):r(\d+):c(\d+)$/

export function parseCellId(cellId: string): { tableId: string; row: number; col: number } | null {
  const m = CELL_ID_RE.exec(cellId)
  if (!m) return null
  return { tableId: m[1], row: Number(m[2]), col: Number(m[3]) }
}

/**
 * 宣称证据条归一化基准（api-v02 §6.3 规则 5）：
 * 优先取对应表格同一列（含未列出的行）的非表头单元格数值最大值；
 * 找不到表格网格时回退为当前 comparisons 的最大值。
 */
export function computeColumnMax(
  tables: Table[] | undefined,
  comparisons: ClaimComparison[],
): number {
  const firstCellCmp = comparisons.find((c) => c.evidence.kind === 'cell' && c.resolved)
  let colMax = 0
  if (firstCellCmp && firstCellCmp.evidence.kind === 'cell' && tables) {
    const parsed = parseCellId(firstCellCmp.evidence.cell_id)
    if (parsed) {
      const table = tables.find((t) => t.table_id === parsed.tableId)
      if (table?.grid) {
        for (const cell of table.grid.cells) {
          if (!cell.is_header && cell.col === parsed.col && typeof cell.value === 'number' && Number.isFinite(cell.value)) {
            if (Math.abs(cell.value) > colMax) colMax = Math.abs(cell.value)
          }
        }
      }
    }
  }
  for (const cmp of comparisons) {
    const v = cmp.resolved?.value
    if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) > colMax) {
      colMax = Math.abs(v)
    }
  }
  return colMax > 0 ? colMax : 1
}

export function findTableById(tables: Table[] | undefined, tableId: string | undefined): Table | null {
  if (!tables || !tableId) return null
  return tables.find((t) => t.table_id === tableId) ?? null
}

/**
 * 将 block_id 转为可读出处标签（如 `Table 1 · p.7`、`§3.2 · p.5`、`Figure 1 · p.4`）。
 */
export function formatAnchorLabel(
  structure: Structure | null,
  blockId: string | undefined,
  fallback = '查看原文',
): string {
  if (!structure || !blockId) return fallback
  const fig = structure.figures.find((f) => f.caption_block_id === blockId || f.block_ids.includes(blockId))
  if (fig) {
    const name = fig.label ?? fig.figure_id
    return fig.page ? `${name} · p.${fig.page}` : name
  }
  const tab = structure.tables.find((t) => t.block_id === blockId)
  if (tab) {
    const name = tab.label ?? tab.table_id
    return tab.page ? `${name} · p.${tab.page}` : name
  }
  const sec = structure.sections.find((s) => s.section_id === blockId)
  if (sec) {
    const name = sec.number ? `§${sec.number}` : sec.title.slice(0, 16)
    return sec.page ? `${name} · p.${sec.page}` : name
  }
  return fallback
}
