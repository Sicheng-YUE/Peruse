/**
 * 构建时 @tailwindcss/vite:generate:build 处理 .css 不返回 sourcemap，rolldown 因 build.sourcemap 报 SOURCEMAP_BROKEN。
 * 这条只涉及 CSS 模块在 JS 图里的占位（最终 CSS 单独抽出，JS sourcemap 不受影响），无法在我们这边修正：
 * 打开 css.devSourcemap 让 Tailwind 产出 map 后，同样的警告会转到 vite:css。只过滤这一种组合（告警码、插件、固定文案），且只认入口样式 src/index.css（去掉 ?query 后路径完全一致）；
 * 其他插件、其他文件（包括别的 .css）的 sourcemap 警告照常显示。
 */
/**
 * rolldown 对这一组合给出的固定文案（正文到“for the transformation.”为止）。
 */
export const TAILWIND_SOURCEMAP_MESSAGE =
  "[SOURCEMAP_BROKEN] Sourcemap is likely to be incorrect: a plugin (@tailwindcss/vite:generate:build) was used to transform files, but didn't generate a sourcemap for the transformation."

/**
 * 正文后的固定尾缀（rolldown 1.x / vite 8.4.2 实测）。整条文案按“正文 + 尾缀”精确比对，只容许末尾一个换行；
 * 任何一处变化（插件改名、告警含义或排障链接变了）都不再过滤，让警告重新出现，由人复核后再更新这里。
 */
export const TAILWIND_SOURCEMAP_SUFFIX =
  ' Consult the plugin documentation for help: https://rolldown.rs/guide/troubleshooting#warning-sourcemap-is-likely-to-be-incorrect'

const FULL_MESSAGE = TAILWIND_SOURCEMAP_MESSAGE + TAILWIND_SOURCEMAP_SUFFIX

export function isTailwindCssSourcemapNoise(
  log: { code?: string; plugin?: string; id?: string; message?: string },
  cssEntry: string,
): boolean {
  if (log.code !== 'SOURCEMAP_BROKEN' || log.plugin !== '@tailwindcss/vite:generate:build') return false
  if (typeof log.message !== 'string') return false
  if (log.message !== FULL_MESSAGE && log.message !== `${FULL_MESSAGE}\n`) return false
  if (typeof log.id !== 'string') return false
  const norm = (p: string) => p.replace(/\\/g, '/')
  return norm(log.id.split('?')[0]) === norm(cssEntry)
}

/**
 * rolldown onLog 的过滤入口：只在 warn 级别上过滤这一条噪声。
 * error（以及 info/debug）级别一律放行——即使内容与噪声完全相同，也不能被吞掉。
 */
export function shouldDropBuildLog(
  level: string,
  log: { code?: string; plugin?: string; id?: string; message?: string },
  cssEntry: string,
): boolean {
  return level === 'warn' && isTailwindCssSourcemapNoise(log, cssEntry)
}
