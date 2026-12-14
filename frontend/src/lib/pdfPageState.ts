/**
 * 精读页 PDF 页码意图（v0.2 页码状态统一）。
 *
 * 精读页的“要定位到哪一页”只有一个来源：App 持有的 `PdfPageIntent`。
 * source 明确区分四种产生原因，DeepReadPage 应用后经 onConsumed 回调立即清除，
 * 避免旧页码在后续的 ?b= / 续读 / 换论文场景里再次生效。
 *
 *  - open     ：初次打开（刷新 / 从书架进入）恢复后端 reading-state 或本地缓存页
 *  - block    ：URL ?b=<block> 块跳转（含离开重进）
 *  - manual   ：用户点击「PDF 原版」手动切回左栏，保持当前页
 *  - external ：全景页裁图失败「在 PDF 中查看 p.N」等外部跳页
 *
 * 优先级：App 同一时刻只保留一个意图；新的导航会覆盖旧意图，消费后置空。
 * 因此 DeepReadPage 不需要按页码做长期记忆，也不会把程序化恢复误判成用户切换。
 */
export type PdfPageIntentSource = 'open' | 'block' | 'manual' | 'external'

export interface PdfPageIntent {
  /** 单调递增的意图 id：消费回调与 DeepReadPage 的应用记忆都以它为准 */
  seq: number
  paperId: string
  page: number
  source: PdfPageIntentSource
  /** block 来源时携带块 id，便于日志 / 断言与去重 */
  blockId?: string
}
