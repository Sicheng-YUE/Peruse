import type { PaperBlock } from '../api/types'
import { resolveJumpTarget, type SectionIndex } from '../lib/sectionTree'

export interface JumpViewer {
  scrollToPage: (page: number, top?: number | null) => void
}

export type JumpNotice = { kind: 'ancestor'; viaTitle: string } | { kind: 'no-coords' } | null

/**
 * 章节点击 → 左栏跳页。返回需要给用户的轻提示：
 * 回退到上级章节时提示；整条路径无坐标时显示“无坐标”，左栏保持当前页。
 */
export function jumpToSection(
  sectionId: string,
  blocks: PaperBlock[],
  index: SectionIndex,
  viewer: JumpViewer | null,
): JumpNotice {
  const target = resolveJumpTarget(sectionId, blocks, index)
  if (target.kind === 'none') return { kind: 'no-coords' }
  viewer?.scrollToPage(target.page, target.top)
  if (target.source === 'ancestor') return { kind: 'ancestor', viaTitle: index.byId.get(target.viaId)?.title ?? '' }
  return null
}
