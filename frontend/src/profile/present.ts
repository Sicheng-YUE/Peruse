import { presentError, type ErrorPresentation } from '../api/errors'
import type { ApiError } from '../api/types'
import { DEFAULT_PAPERLIBRARY_PATH } from './labels'
import { PROFILE_FIELDS, type ProfileItem, type ResearchProfile } from './types'

/** 画像相关错误码 → 标题与建议；其余回落到全局 presentError */
export function presentProfileError(err: ApiError): ErrorPresentation {
  switch (err.code) {
    case 'PAPERLIBRARY_DISABLED':
      return {
        title: 'PaperLibrary 渠道未开启',
        hint: 'v0.2 暂未开放 PaperLibrary 联动，请改用自然语言描述或上传论文/简历。',
      }
    case 'PAPERLIBRARY_DIR_MISSING':
      return {
        title: '找不到 PaperLibrary 目录',
        hint: `请检查本地服务的环境变量 XUNWEN_PAPERLIBRARY_DIR 配置（默认 ${DEFAULT_PAPERLIBRARY_PATH}），确认目录存在且可读；也可改用上传论文 / 手写描述。`,
      }
    case 'PAPERLIBRARY_UNAVAILABLE':
      return {
        title: 'PaperLibrary 索引或入口文件缺失',
        hint: '库目录存在，但缺少可读取的 TAGS.md、papers 目录，或深度提炼所需的 START_HERE.md。请检查库目录内容，或改用上传论文 / 手写描述。',
      }
    case 'PROFILE_REVISION_CONFLICT':
      return { title: '画像已在别处被修改', hint: '已重新读取最新版本，请在此基础上再改一次。' }
    case 'CANDIDATE_BATCH_UNAVAILABLE':
      return { title: '这批候选已失效', hint: '候选已合入、已过期（24 小时），或画像在审阅期间被改过。请重新导入。' }
    case 'PROFILE_MODEL_UNAVAILABLE':
      return {
        title: '模型服务暂不可用',
        hint: '模型服务暂不可用，配置模型后可用；PaperLibrary 同步不需要模型。',
      }
    case 'PROFILE_MODEL_FAILED':
      return { title: '模型调用失败', hint: '画像没有被改动。可以稍后重新发起。' }
    case 'PROFILE_MODEL_INVALID_OUTPUT':
      return { title: '模型返回的候选格式不对', hint: '画像没有被改动。可以重新发起，或换个模型。' }
    case 'PROFILE_MODEL_TIMEOUT':
      return { title: '模型调用超时', hint: '画像没有被改动。可以稍后重新发起。' }
    case 'NOT_FOUND':
      return { title: '找不到这个画像', hint: '它可能已被删除，请刷新列表。' }
    case 'UNSUPPORTED_FORMAT':
      return { title: '不支持的格式', hint: '只支持 .pdf、.docx 和 UTF-8 编码的 .md 文件。' }
    case 'PARSE_FAILED':
      return { title: '读不出文档内容', hint: '文档可能没有可提取的文字（如扫描件）。可换一份文件，或改用手写描述。' }
    default:
      return presentError(err)
  }
}

export const PROFILE_WARNING_CODES = new Set([
  'PAPERLIBRARY_DISABLED',
  'PAPERLIBRARY_DIR_MISSING',
  'PAPERLIBRARY_UNAVAILABLE',
  'PROFILE_REVISION_CONFLICT',
  'CANDIDATE_BATCH_UNAVAILABLE',
  'PROFILE_MODEL_UNAVAILABLE',
  'PROFILE_MODEL_TIMEOUT',
])


/**
 * 画像是否有「可用于发送的条目」：与后端 active_snapshot/require_summary 同口径——
 * 至少一个条目既未被隐藏、其来源也未被整体隐藏。空画像等同于无画像（结合我的方向需要它）。
 */
export function profileHasUsableContent(profile: ResearchProfile): boolean {
  const hiddenSources = new Set<string>(profile.hidden_sources)
  const usable = (item: ProfileItem | null | undefined) =>
    Boolean(item && !item.hidden && !hiddenSources.has(item.source) && item.value.trim())
  return PROFILE_FIELDS.some((field) => {
    const v = profile[field]
    return Array.isArray(v) ? v.some(usable) : usable(v)
  })
}
