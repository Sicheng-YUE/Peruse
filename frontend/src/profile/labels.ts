import type { DocumentKind, ImportChannel, ProfileField, ProfileSource } from './types'

export const SOURCE_LABEL: Record<ProfileSource, string> = {
  manual: '手写',
  cv: '简历',
  own_paper: '我的论文',
  paperlibrary: 'PaperLibrary',
}

/** 阅读级别是自由文本；这些只是输入建议（调研报告 §4.1） */
export const PERSONA_SUGGESTIONS = ['本科入门', '硕博精读', '跨方向', '工程落地']

export const FIELD_LABEL: Record<ProfileField, string> = {
  persona_level: '阅读级别',
  primary_domains: '主攻领域',
  interest_topics: '感兴趣的子方向',
  current_project_brief: '当前课题',
  familiar_background: '已熟悉的背景',
  reference_anchors: '参考锚点',
  focus_dimensions: '重点关注维度',
}

export const FIELD_HINT: Record<ProfileField, string> = {
  persona_level: '阅读深度与角色偏好，如本科入门、硕博精读、跨方向、工程落地。',
  primary_domains: '长期主攻的研究领域。',
  interest_topics: '感兴趣、想跟进的子方向。',
  current_project_brief: '正在做的课题、核心问题与待解痛点。',
  familiar_background: '已熟知的概念、模型与技术栈，精读时跳过基础科普。',
  reference_anchors: '代表论文、常用基线、惯用数据集，用来做基线差异对比。',
  focus_dimensions: '读论文时重点看的维度，如消融严谨性、公式推导、可复现性。',
}

export const CHANNEL_LABEL: Record<ImportChannel, string> = {
  text: '自然语言描述',
  document: '我的论文或简历',
  paperlibrary: 'PaperLibrary',
}

export const DOC_KIND_LABEL: Record<DocumentKind, string> = {
  cv: '简历',
  own_paper: '我的论文',
  proposal: '开题报告',
}

/** 契约限制 */
export const TEXT_MIN = 50
export const TEXT_MAX = 300
export const NAME_MAX = 100
export const BRIEF_MAX = 2000
export const ITEM_MAX = 500
export const LIST_MAX = 100
export const DOC_EXTENSIONS = ['.pdf', '.docx', '.md'] as const
export const MAX_DOC_BYTES = 100 * 1024 * 1024
export const DEFAULT_PAPERLIBRARY_PATH = '~/PaperLibrary'
