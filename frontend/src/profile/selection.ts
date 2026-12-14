import { fileExtension } from '../api/http'
import type { ApiError } from '../api/types'
import { isListField } from './fields'
import { DOC_EXTENSIONS, MAX_DOC_BYTES } from './labels'
import type { Candidate, CandidateBatch } from './types'

const PAPERLIBRARY_DEFAULT_TOP = 5

/** 提取候选的出现次数：优先读后端 evidence.count（非负有限数字），否则从 label（如「TAGS · 12 篇」）解析 */
function evidenceCount(c: Candidate): number {
  const ev = c.evidence
  if (!ev) return 0
  if (typeof ev.count === 'number' && Number.isFinite(ev.count) && ev.count >= 0) return ev.count
  const m = typeof ev.label === 'string' ? /(\d+)\s*篇/.exec(ev.label) : null
  return m ? Number(m[1]) : 0
}

/** 勾选全部新增项（单值字段最多选一项；replace 仍需明确勾选，skip 禁用） */
export function allAddSelection(batch: CandidateBatch): Set<string> {
  const s = new Set<string>()
  const singleTaken = new Set<string>()
  for (const c of batch.candidates) {
    if (c.action !== 'add') continue
    if (!isListField(c.field)) {
      if (singleTaken.has(c.field)) continue
      singleTaken.add(c.field)
    }
    s.add(c.id)
  }
  return s
}

/**
 * 默认勾选：
 *  - PaperLibrary：只勾选出现次数最多的前 5 条新增项，其余默认不勾
 *  - 其它渠道：全部新增项
 *  - replace 仍需明确勾选，skip 禁用
 */
export function defaultSelection(batch: CandidateBatch): Set<string> {
  if (batch.channel !== 'paperlibrary') return allAddSelection(batch)
  const adds = batch.candidates
    .map((c, index) => ({ c, index, count: evidenceCount(c) }))
    .filter((x) => x.c.action === 'add')
    .sort((a, b) => b.count - a.count || a.index - b.index)

  const s = new Set<string>()
  const singleTaken = new Set<string>()
  for (const { c } of adds) {
    if (s.size >= PAPERLIBRARY_DEFAULT_TOP) break
    if (!isListField(c.field)) {
      if (singleTaken.has(c.field)) continue
      singleTaken.add(c.field)
    }
    s.add(c.id)
  }
  return s
}

/** 本地预检（服务端仍会复核）；通过返回 null */
export function precheckDocument(file: Pick<File, 'name' | 'size'>): ApiError | null {
  if (!(DOC_EXTENSIONS as readonly string[]).includes(fileExtension(file.name)))
    return { code: 'UNSUPPORTED_FORMAT', message: `「${file.name}」不是 .pdf、.docx 或 .md 文件。`, retryable: false }
  if (file.size === 0) return { code: 'INVALID_REQUEST', message: `「${file.name}」是空文件。`, retryable: false }
  if (file.size > MAX_DOC_BYTES) return { code: 'FILE_TOO_LARGE', message: `「${file.name}」超过 100 MiB 上限。`, retryable: false }
  return null
}

