import { useEffect, useRef, useState } from 'react'
import type { Table, TableGrid } from '../api/v02Types'

export interface TableGridViewProps {
  table: Table
  highlightedCellId?: string | null
  highlightToken?: number
  onCellClick?: (cellId: string) => void
  /** 表格结构识别失败时给出「在 PDF 中查看 p.N」 */
  onOpenPdfPage?: (page: number) => void
}

/**
 * 表格 HTML 网格渲染（规格 §3.3 & api-v02 §1.2/§1.4）：
 * - 按 TableGrid 渲染 thead / tbody，支持 row_span / col_span
 * - 单元格可单独高亮（1.5 秒柔和闪烁）
 * - 低置信表（confidence === 'low'）与上标拍平未恢复单元格（exponent_flattened && value === null）按 M1 约定标灰待核对
 * - 不在前端自行添加橙色（遵守 §5.2 颜色语义）
 */
export function TableGridView({
  table,
  highlightedCellId = null,
  highlightToken = 0,
  onCellClick,
  onOpenPdfPage,
}: TableGridViewProps) {
  const grid: TableGrid | null = table.grid
  const [brokenCropUrl, setBrokenCropUrl] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!highlightedCellId || !wrapRef.current) return
    const targetCell = wrapRef.current.querySelector<HTMLElement>(`[data-cell-id="${CSS.escape(highlightedCellId)}"]`)
    if (targetCell && typeof targetCell.scrollIntoView === 'function') {
      targetCell.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' })
    }
  }, [highlightedCellId, highlightToken])

  if (!grid) {
    // 表格结构识别失败（§6.2）：该表的单元格证据不可用；有裁图就显示裁图，否则显示图注与「在 PDF 中查看」
    const cropOk = Boolean(table.crop && brokenCropUrl !== table.crop.url)
    return (
      <figure style={{ margin: 0 }} data-testid="table-no-grid">
        {cropOk && table.crop ? (
          <div className="paper-figure-box">
            <img
              src={table.crop.url}
              alt={table.caption ?? table.label ?? '表格裁图'}
              loading="lazy"
              decoding="async"
              onError={() => setBrokenCropUrl(table.crop!.url)}
            />
          </div>
        ) : (
          <div className="paper-figure-fallback">
            <span>{table.crop ? '裁图加载失败' : '暂无表格裁图'}</span>
            {table.page && onOpenPdfPage && (
              <button type="button" className="cite-link" onClick={() => onOpenPdfPage(table.page!)}>
                在 PDF 中查看 p.{table.page}
              </button>
            )}
          </div>
        )}
        <p className="setting-desc" role="note" style={{ margin: '6px 0 0' }}>
          表格结构未能识别，该表的单元格证据不可用。
        </p>
        {(table.label || table.caption) && (
          <figcaption className="paper-caption">
            {table.label ? `${table.label}: ` : ''}
            {table.caption ?? ''}
          </figcaption>
        )}
      </figure>
    )
  }

  const rows = Array.from({ length: grid.n_rows }, (_, r) =>
    grid.cells.filter((c) => c.row === r).sort((a, b) => a.col - b.col),
  )
  const headerCount = Math.max(0, Math.min(grid.n_rows, grid.header_rows))
  const headRows = headerCount > 0 ? rows.slice(0, headerCount) : []
  const bodyRows = rows.slice(headerCount)

  return (
    <div ref={wrapRef} data-table-id={table.table_id}>
      <div className="paper-table-head">
        <div className="paper-caption" style={{ margin: 0, fontWeight: 600 }}>
          {table.label ? `${table.label}: ` : ''}
          {table.caption ?? ''}
        </div>
        {grid.confidence === 'low' && (
          <span
            className="table-confidence-badge"
            data-testid={`table-low-conf-${table.table_id}`}
            title="该表存在合并单元格或格式歧义，不作为自动数字证据"
          >
            结构低置信 · 待核对
          </span>
        )}
      </div>

      <div className={`paper-table-wrap${grid.confidence === 'low' ? ' low-confidence' : ''}`}>
        <table className="paper-table">
          {headRows.length > 0 && (
            <thead>
              {headRows.map((cells, rIdx) => (
                <tr key={`h-${rIdx}`}>
                  {cells.map((cell) => {
                    const isHighlighted = highlightedCellId === cell.cell_id
                    return (
                      <th
                        key={cell.cell_id}
                        data-cell-id={cell.cell_id}
                        colSpan={cell.col_span > 1 ? cell.col_span : undefined}
                        rowSpan={cell.row_span > 1 ? cell.row_span : undefined}
                        className={isHighlighted ? 'cell-highlighted cell-flash' : undefined}
                      >
                        {cell.recovered_text ?? cell.text}
                      </th>
                    )
                  })}
                </tr>
              ))}
            </thead>
          )}
          <tbody>
            {bodyRows.map((cells, rIdx) => (
              <tr key={`b-${rIdx}`}>
                {cells.map((cell) => {
                  const isHighlighted = highlightedCellId === cell.cell_id
                  const isFlattenedUnverified = cell.exponent_flattened && cell.value === null
                  const isRowHeader = cell.is_header || cell.col < grid.header_cols
                  const display = cell.recovered_text ?? cell.text
                  const classes = [
                    isRowHeader ? 'cell-row-header' : '',
                    cell.bold ? 'cell-bold' : '',
                    isFlattenedUnverified ? 'cell-low-confidence' : '',
                    isHighlighted ? 'cell-highlighted cell-flash' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')

                  const title = isFlattenedUnverified
                    ? '检测到上标可能被拍平且无法自动恢复，标为待核对'
                    : cell.recovered_text
                      ? `已从 PDF 文字层恢复（原始文本：${cell.text}）`
                      : undefined

                  return (
                    <td
                      key={`${cell.cell_id}-${isHighlighted ? highlightToken : 0}`}
                      data-cell-id={cell.cell_id}
                      data-cell-highlighted={isHighlighted ? 'true' : undefined}
                      data-cell-low-confidence={isFlattenedUnverified ? 'true' : undefined}
                      colSpan={cell.col_span > 1 ? cell.col_span : undefined}
                      rowSpan={cell.row_span > 1 ? cell.row_span : undefined}
                      className={classes || undefined}
                      title={title}
                      onClick={onCellClick ? () => onCellClick(cell.cell_id) : undefined}
                    >
                      <span>{display}</span>
                      {isFlattenedUnverified && (
                        <span className="cell-unverified-tag" aria-label="待核对">
                          待核对
                        </span>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
