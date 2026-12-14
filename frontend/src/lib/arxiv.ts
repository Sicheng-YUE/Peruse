/**
 * arXiv 标识归一化（仅用于 mock 与输入框提示；真正的校验以后端为准）。
 * 支持：裸 ID（新/旧格式，可带版本号）、arxiv.org/abs/… 与 /pdf/… 链接（可带 .pdf、查询串、片段）。
 */
const NEW_ID = /^(\d{4}\.\d{4,5})(v\d+)?$/
const OLD_ID = /^([a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7})(v\d+)?$/

export interface ArxivId {
  /** 不含版本号 */
  base: string
  version: string | null
  /** base + version */
  full: string
}

function matchId(s: string): ArxivId | null {
  const m = NEW_ID.exec(s) ?? OLD_ID.exec(s)
  if (!m) return null
  const version = m[2] ?? null
  return { base: m[1], version, full: m[1] + (version ?? '') }
}

export function parseArxivIdentifier(raw: string): ArxivId | null {
  let s = raw.trim()
  if (!s) return null
  s = s.replace(/^arxiv:/i, '')
  const direct = matchId(s)
  if (direct) return direct

  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  if (host !== 'arxiv.org' && host !== 'www.arxiv.org' && host !== 'export.arxiv.org') return null
  const m = /^\/(abs|pdf)\/(.+?)\/?$/.exec(url.pathname)
  if (!m) return null
  let id: string
  try {
    id = decodeURIComponent(m[2])
  } catch {
    // 坏的百分号编码（如 /abs/%、/abs/%E4%B）：按无效标识处理，不抛出
    return null
  }
  if (m[1] === 'pdf') id = id.replace(/\.pdf$/i, '')
  return matchId(id)
}

/** 输入看起来像 arXiv（用于输入框即时提示，不阻断提交） */
export function looksLikeArxiv(raw: string): boolean {
  try {
    return parseArxivIdentifier(raw) !== null
  } catch {
    return false
  }
}
