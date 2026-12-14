import type { PaperBlock } from '../api/types'
import type {
  BlueprintContent,
  BlueprintStage,
  CardItem,
  CardsView,
  ClaimEntry,
  ClaimsContent,
  Equation,
  ModuleNode,
  ModulesContent,
  Structure,
  SymbolCandidate,
  SymbolEntry,
  SymbolsContent,
} from '../api/v02Types'

// ---------- 1. 方法模块图：从左到右分层拓扑布局（无外部布局库） ----------

export interface LayeredModuleNode {
  node: ModuleNode
  index: number
  layer: number
  row: number
}

export interface LayeredModuleGraph {
  layers: LayeredModuleNode[][]
  nodesById: Map<string, LayeredModuleNode>
  orderedNodes: LayeredModuleNode[]
  edges: { from: string; to: string; label: string | null }[]
}

/**
 * 对 2–8 个方法模块节点按 DAG 边做从左到右分层（Kahn 拓扑 + 最长路径分层）。
 * 若存在环或无边，安全回退为按原始顺序依次排布，绝不死循环。
 */
export function layoutModuleGraph(content: ModulesContent | undefined): LayeredModuleGraph {
  const rawNodes = (content?.nodes ?? []).slice(0, 8)
  const nodesById = new Map<string, LayeredModuleNode>()
  if (rawNodes.length === 0) {
    return { layers: [], nodesById, orderedNodes: [], edges: [] }
  }

  const nodeIds = new Set(rawNodes.map((n) => n.id))
  const validEdges = (content?.edges ?? []).filter(
    (e) => nodeIds.has(e.from) && nodeIds.has(e.to) && e.from !== e.to,
  )

  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const n of rawNodes) {
    inDegree.set(n.id, 0)
    adj.set(n.id, [])
  }
  for (const e of validEdges) {
    adj.get(e.from)!.push(e.to)
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1)
  }

  // Kahn 拓扑排序 + 最长路径深度作为列号（layer）
  const layerOf = new Map<string, number>()
  const queue: string[] = []
  for (const n of rawNodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      layerOf.set(n.id, 0)
      queue.push(n.id)
    }
  }

  const visited = new Set<string>()
  while (queue.length > 0) {
    const u = queue.shift()!
    visited.add(u)
    const uLayer = layerOf.get(u) ?? 0
    for (const v of adj.get(u) ?? []) {
      const nextLayer = Math.max(layerOf.get(v) ?? 0, uLayer + 1)
      layerOf.set(v, nextLayer)
      const deg = (inDegree.get(v) ?? 1) - 1
      inDegree.set(v, deg)
      if (deg === 0) queue.push(v)
    }
  }

  // 若图里没有边（所有节点入度为 0），按原始顺序排成从左到右的线性层
  if (validEdges.length === 0) {
    rawNodes.forEach((n, idx) => layerOf.set(n.id, idx))
  } else {
    // 环回退：未访问的节点按剩余顺序放在末尾层
    let maxL = 0
    for (const l of layerOf.values()) maxL = Math.max(maxL, l)
    for (const n of rawNodes) {
      if (!visited.has(n.id)) {
        maxL += 1
        layerOf.set(n.id, maxL)
      }
    }
  }

  // 压缩层号，确保 0..L-1 连续
  const uniqueLayers = Array.from(new Set(layerOf.values())).sort((a, b) => a - b)
  const compactLayer = new Map<number, number>()
  uniqueLayers.forEach((l, i) => compactLayer.set(l, i))

  const layers: LayeredModuleNode[][] = uniqueLayers.map(() => [])
  for (const n of rawNodes) {
    const l = compactLayer.get(layerOf.get(n.id) ?? 0) ?? 0
    const row = layers[l].length
    const item: LayeredModuleNode = { node: n, index: 0, layer: l, row }
    layers[l].push(item)
  }

  const orderedNodes: LayeredModuleNode[] = []
  for (const col of layers) {
    for (const item of col) {
      item.index = orderedNodes.length
      orderedNodes.push(item)
      nodesById.set(item.node.id, item)
    }
  }

  return { layers, nodesById, orderedNodes, edges: validEdges }
}

// ---------- 2. 符号统一视图（AI 定义 + 候选符号降级） ----------

export interface ResolvedSymbol {
  key: string
  latex: string
  flat: string
  /** 来自 AI symbols 卡片的定义；无 AI 定义时为 null */
  entry: SymbolEntry | null
  /** 来自 structure.symbol_candidates 的纯解析候选 */
  candidate: SymbolCandidate | null
  /** 出现过的所有块 ID（去重） */
  occurrenceBlockIds: string[]
  /** 出现过的公式编号标签，如 "Eq.(1)" */
  equationLabels: string[]
}

export function normalizeLatexForMatch(s: string): string {
  return s.replace(/\s+/g, '').replace(/^\$+|\$+$/g, '')
}

export function buildSymbolRegistry(
  symbolsContent: SymbolsContent | undefined,
  structure: Structure | null,
): {
  all: ResolvedSymbol[]
  byKey: Map<string, ResolvedSymbol>
  byBlockId: Map<string, ResolvedSymbol[]>
} {
  const eqById = new Map<string, Equation>()
  for (const eq of structure?.equations ?? []) {
    eqById.set(eq.equation_id, eq)
  }

  const candidates = structure?.symbol_candidates ?? []
  const candidateById = new Map<string, SymbolCandidate>()
  const candidateByNorm = new Map<string, SymbolCandidate>()
  for (const c of candidates) {
    candidateById.set(c.symbol_id, c)
    candidateByNorm.set(normalizeLatexForMatch(c.latex), c)
  }

  const matchedCandidateIds = new Set<string>()
  const all: ResolvedSymbol[] = []
  const byKey = new Map<string, ResolvedSymbol>()

  const buildEqLabels = (blockIds: string[]): string[] => {
    const labels: string[] = []
    for (const bid of blockIds) {
      const eq = eqById.get(bid)
      if (eq) {
        const num = eq.number ? eq.number.replace(/^\(|\)$/g, '') : null
        labels.push(num ? `Eq.(${num})` : `公式 ${eq.page ? `p.${eq.page}` : bid}`)
      }
    }
    return Array.from(new Set(labels))
  }

  // 1) AI 已定义符号
  for (const entry of symbolsContent?.symbols ?? []) {
    const cand =
      (entry.symbol_id ? candidateById.get(entry.symbol_id) : undefined) ??
      candidateByNorm.get(normalizeLatexForMatch(entry.latex)) ??
      null
    if (cand) matchedCandidateIds.add(cand.symbol_id)

    const occSet = new Set<string>()
    if (entry.defined_in) occSet.add(entry.defined_in)
    for (const a of entry.meaning.anchors) occSet.add(a)
    for (const o of cand?.occurrences ?? []) occSet.add(o.block_id)

    const occList = Array.from(occSet)
    const item: ResolvedSymbol = {
      key: `sym:${entry.id}`,
      latex: entry.latex,
      flat: cand?.flat ?? entry.latex.replace(/[_^{}\\\s]/g, ''),
      entry,
      candidate: cand,
      occurrenceBlockIds: occList,
      equationLabels: buildEqLabels(occList),
    }
    all.push(item)
    byKey.set(item.key, item)
  }

  // 2) 未被 AI 定义覆盖的候选符号（仍可点，弹层显示「出现于 Eq.(n)」并标待核对）
  for (const cand of candidates) {
    if (matchedCandidateIds.has(cand.symbol_id)) continue
    const occList = Array.from(new Set(cand.occurrences.map((o) => o.block_id)))
    const item: ResolvedSymbol = {
      key: `cand:${cand.symbol_id}`,
      latex: cand.latex,
      flat: cand.flat,
      entry: null,
      candidate: cand,
      occurrenceBlockIds: occList,
      equationLabels: buildEqLabels(occList),
    }
    all.push(item)
    byKey.set(item.key, item)
  }

  // 3) 按块 ID 反查索引
  const byBlockId = new Map<string, ResolvedSymbol[]>()
  for (const sym of all) {
    for (const bid of sym.occurrenceBlockIds) {
      const list = byBlockId.get(bid) ?? []
      list.push(sym)
      byBlockId.set(bid, list)
    }
  }

  // 补充：对已解码公式，若某符号 LaTeX 出现在公式文本中但未在 occurrences 中列出，也关联该公式块
  for (const eq of structure?.equations ?? []) {
    if (!eq.latex) continue
    const eqNorm = normalizeLatexForMatch(eq.latex)
    const existing = byBlockId.get(eq.equation_id) ?? []
    const existingKeys = new Set(existing.map((s) => s.key))
    for (const sym of all) {
      if (existingKeys.has(sym.key)) continue
      const symNorm = normalizeLatexForMatch(sym.latex)
      if (symNorm.length >= 2 && eqNorm.includes(symNorm)) {
        existing.push(sym)
        existingKeys.add(sym.key)
      }
    }
    if (existing.length > 0) byBlockId.set(eq.equation_id, existing)
  }

  return { all, byKey, byBlockId }
}

// ---------- 3. 锚点反查（左栏当前段落 → 右栏相关卡片） ----------

export interface RelatedBlueprintItem {
  stageKey: 'problem' | 'method' | 'result' | 'limitation' | 'limitation_item'
  stageLabel: string
  item: CardItem
  basis?: 'acknowledged' | 'inferred'
  keyMetricLabel?: string
  keyMetricDisplay?: string
  cellId?: string
  tableBlockId?: string
}

export interface RelatedCardsForBlock {
  claims: ClaimEntry[]
  blueprintItems: RelatedBlueprintItem[]
  symbols: ResolvedSymbol[]
  modules: ModuleNode[]
}

const STAGE_LABELS: Record<'problem' | 'method' | 'result' | 'limitation', string> = {
  problem: '骨架 · 问题',
  method: '骨架 · 方法',
  result: '骨架 · 结果',
  limitation: '骨架 · 局限',
}

export function findRelatedCardsForBlock(
  blockId: string,
  cardsView: CardsView | null,
  structure: Structure | null,
  symbolByBlock: Map<string, ResolvedSymbol[]>,
): RelatedCardsForBlock {
  if (!blockId) {
    return { claims: [], blueprintItems: [], symbols: [], modules: [] }
  }

  const tableBlockByTableId = new Map<string, string>()
  for (const t of structure?.tables ?? []) {
    tableBlockByTableId.set(t.table_id, t.block_id)
  }

  // 1. Claims
  const claimsContent = cardsView?.cards.claims?.result?.content as ClaimsContent | undefined
  const claims: ClaimEntry[] = []
  for (const entry of claimsContent?.claims ?? []) {
    const directHit = entry.claim.anchors.includes(blockId)
    const evidenceHit = entry.comparisons.some((cmp) => {
      const r = cmp.resolved
      if (!r) return false
      if (r.kind === 'text' && r.block_id === blockId) return true
      if (r.kind === 'cell' && r.table_id && tableBlockByTableId.get(r.table_id) === blockId) return true
      return false
    })
    if (directHit || evidenceHit) claims.push(entry)
  }

  // 2. Blueprint stages & limitation items
  const blueprintContent = cardsView?.cards.blueprint?.result?.content as BlueprintContent | undefined
  const blueprintItems: RelatedBlueprintItem[] = []
  if (blueprintContent) {
    const checkStage = (key: 'problem' | 'method' | 'result' | 'limitation', stage: BlueprintStage | undefined) => {
      if (!stage) return
      const directHit = stage.sentence.anchors.includes(blockId)
      const ev = stage.key_metric?.evidence
      const evHit =
        Boolean(ev && ev.kind === 'text' && ev.block_id === blockId) ||
        Boolean(ev && ev.kind === 'cell' && ev.table_id && tableBlockByTableId.get(ev.table_id) === blockId)
      if (directHit || evHit) {
        blueprintItems.push({
          stageKey: key,
          stageLabel: STAGE_LABELS[key],
          item: stage.sentence,
          keyMetricLabel: stage.key_metric?.label,
          keyMetricDisplay: stage.key_metric?.evidence.display,
          cellId: ev?.kind === 'cell' ? ev.cell_id : undefined,
          tableBlockId: ev?.kind === 'cell' && ev.table_id ? tableBlockByTableId.get(ev.table_id) : undefined,
        })
      }
    }
    checkStage('problem', blueprintContent.problem)
    checkStage('method', blueprintContent.method)
    checkStage('result', blueprintContent.result)
    checkStage('limitation', blueprintContent.limitation)

    for (const lim of blueprintContent.limitation?.items ?? []) {
      if (lim.anchors.includes(blockId)) {
        blueprintItems.push({
          stageKey: 'limitation_item',
          stageLabel: '骨架 · 局限要点',
          item: lim,
          basis: lim.basis,
        })
      }
    }
  }

  // 3. Symbols
  const symbols = symbolByBlock.get(blockId) ?? []

  // 4. Modules
  const modulesContent = cardsView?.cards.modules?.result?.content as ModulesContent | undefined
  const modules = (modulesContent?.nodes ?? []).filter(
    (node) => node.mechanism.anchors.includes(blockId) || node.equation_ids.includes(blockId),
  )

  return { claims, blueprintItems, symbols, modules }
}

// ---------- 4. 锚点合法性与位置标签 ----------

export function isBlockValid(blockId: string | null | undefined, blocksById: Map<string, PaperBlock>): boolean {
  if (!blockId) return false
  return blocksById.has(blockId)
}

export function formatBlockCitationLabel(
  blockId: string | null | undefined,
  blocksById: Map<string, PaperBlock>,
  structure: Structure | null,
  fallback = '定位原文',
): string {
  if (!blockId) return fallback
  const blk = blocksById.get(blockId)
  if (!blk) return fallback
  const sec = structure?.sections.find((s) => blk.section_path.includes(s.section_id))
  const secPart = sec?.number ? `§${sec.number}` : null
  const pagePart = blk.page ? `p.${blk.page}` : null
  if (secPart && pagePart) return `${secPart} · ${pagePart}`
  if (secPart) return secPart
  if (pagePart) return pagePart
  return fallback
}
