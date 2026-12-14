/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Peruse v0.2 设计令牌测试（规格 §5.1 / §5.2 / §10 M3 / §11 Q3）：
 *  - 锁住南科大 VI 标准色与暗色 Q3 语义分离（论文事实=中性浅灰实线，品牌交互=偏黄绿提亮墨绿，天青=仅个人视角）
 *  - 不新增红/绿状态色（tokens.css 不含 --status-error / --status-success）
 *  - 校验亮/暗模式下所有正文与关键前景色的 WCAG AA 对比度 ≥ 4.5:1
 *  - 扫描 src/styles/*.css 断言所有 px 字号 ≥ 14px
 *  - 校验四语义在灰度下靠线型（solid / dashed / solid+warn / dotted）可区分
 */
const stylesDir = resolve(process.cwd(), 'src/styles')
const css = readFileSync(resolve(stylesDir, 'tokens.css'), 'utf8')
const commonCss = readFileSync(resolve(stylesDir, 'common.css'), 'utf8')

function block(selector: string): string {
  const i = css.indexOf(`${selector} {`)
  expect(i, `缺少选择器 ${selector}`).toBeGreaterThanOrEqual(0)
  return css.slice(i, css.indexOf('}', i))
}

function parseRawTokens(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)) {
    out[m[1]] = m[2].trim()
  }
  return out
}

function resolveColor(name: string, map: Record<string, string>, fallback?: Record<string, string>): string {
  let val = map[name] ?? fallback?.[name]
  let guard = 0
  while (val && val.startsWith('var(--') && guard++ < 8) {
    const ref = val.slice(6, -1).trim()
    val = map[ref] ?? fallback?.[ref]
  }
  expect(val, `无法解析令牌 --${name}`).toMatch(/^#[0-9a-f]{6}$/i)
  return val!.toLowerCase()
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((part) => {
      const c = parseInt(part, 16) / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = Math.max(relativeLuminance(fg), relativeLuminance(bg))
  const l2 = Math.min(relativeLuminance(fg), relativeLuminance(bg))
  return (l1 + 0.05) / (l2 + 0.05)
}

function hexHue(hex: string): number {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((part) => parseInt(part, 16) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d === 0) return 0
  let h: number
  if (max === r) h = ((g - b) / d) % 6
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return (h * 60 + 360) % 360
}

const lightRaw = parseRawTokens(block(':root'))
const darkRaw = parseRawTokens(block('[data-theme="dark"]'))

describe('v0.2 视觉令牌与 Q3 暗色语义分离', () => {
  it('保留南科大 VI 标准色（墨绿 / 橙 / 天青），不新增红绿状态色', () => {
    expect(resolveColor('sustech-green', lightRaw)).toBe('#003f43')
    expect(resolveColor('sustech-orange', lightRaw)).toBe('#ed6c00')
    expect(resolveColor('sustech-teal', lightRaw)).toBe('#2bb7b3')
    expect(css).not.toContain('--status-error')
    expect(css).not.toContain('--status-success')
  })

  it('原图框在亮暗模式下均保持纯白底', () => {
    expect(resolveColor('bg-figure-frame', lightRaw)).toBe('#ffffff')
    expect(resolveColor('bg-figure-frame', darkRaw, lightRaw)).toBe('#ffffff')
  })

  it('暗色模式下论文事实、品牌交互、个人视角三色明显可分（色相隔开 ≥ 50°）', () => {
    const fact = resolveColor('fact-accent', darkRaw, lightRaw)
    const brand = resolveColor('brand-primary', darkRaw, lightRaw)
    const persona = resolveColor('persona-accent', darkRaw, lightRaw)
    expect(fact).toBe('#c9d6d5')
    expect(brand).toBe('#73b07a')
    expect(persona).toBe('#7cd8d4')
    expect(brand).not.toBe(persona)
    expect(fact).not.toBe(persona)
    expect(fact).not.toBe(brand)
    const hueDiff = Math.abs(hexHue(persona) - hexHue(brand))
    expect(Math.min(hueDiff, 360 - hueDiff)).toBeGreaterThanOrEqual(50)
  })

  it('prefers-color-scheme: dark 回退与 [data-theme="dark"] 令牌键集合一致（不半暗半亮）', () => {
    const mediaStart = css.indexOf(':root:not([data-theme]) {')
    expect(mediaStart).toBeGreaterThan(0)
    const mediaBody = css.slice(mediaStart, css.indexOf('}', mediaStart))
    const mediaRaw = parseRawTokens(mediaBody)
    expect(Object.keys(mediaRaw).sort()).toEqual(Object.keys(darkRaw).sort())
  })

  it('扫描 src/styles/*.css 断言所有 px 字号 ≥ 14px', () => {
    const files = readdirSync(stylesDir).filter((f) => f.endsWith('.css'))
    expect(files.length).toBeGreaterThanOrEqual(4)
    for (const file of files) {
      const content = readFileSync(resolve(stylesDir, file), 'utf8')
      for (const m of content.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/gi)) {
        const size = parseFloat(m[1])
        expect(size, `${file} 存在小于 14px 的字号: ${m[0]}`).toBeGreaterThanOrEqual(14)
      }
    }
    expect(parseFloat(lightRaw['text-body'])).toBeGreaterThanOrEqual(14)
    expect(parseFloat(lightRaw['text-meta'])).toBeGreaterThanOrEqual(14)
  })

  it('灰度下四种语义通过不同边框线型可区分（solid / dashed / solid+warn / dotted）', () => {
    expect(commonCss).toMatch(/\.block-fact\s*\{[^}]*border-left:\s*3px solid/)
    expect(commonCss).toMatch(/\.block-persona\s*\{[^}]*border-left:\s*3px dashed/)
    expect(commonCss).toMatch(/\.block-caution\s*\{[^}]*border-left:\s*3px solid/)
    expect(commonCss).toMatch(/\.block-unverified\s*\{[^}]*border-left:\s*3px dotted/)
  })
})

describe('WCAG AA 对比度（正文与关键前景色 ≥ 4.5:1）', () => {
  const lightPairs: [string, string][] = [
    ['fg-primary', 'bg-page'],
    ['fg-primary', 'bg-surface'],
    ['fg-secondary', 'bg-surface'],
    ['fg-muted', 'bg-surface'],
    ['fg-muted', 'bg-page'],
    ['brand-primary', 'bg-surface'],
    ['fg-on-brand', 'brand-primary'],
    ['fact-accent', 'fact-bg'],
    ['persona-accent', 'persona-bg'],
    ['unverified-text', 'unverified-bg'],
    ['heat-high-fg', 'heat-high-bg'],
    ['heat-mid-fg', 'heat-mid-bg'],
    ['heat-low-fg', 'heat-low-bg'],
  ]

  for (const [fg, bg] of lightPairs) {
    it(`亮色：--${fg} on --${bg} ≥ 4.5:1`, () => {
      const ratio = contrastRatio(resolveColor(fg, lightRaw), resolveColor(bg, lightRaw))
      expect(ratio, `ratio=${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5)
    })
  }

  const darkPairs: [string, string][] = [
    ['fg-primary', 'bg-page'],
    ['fg-primary', 'bg-surface'],
    ['fg-secondary', 'bg-surface'],
    ['fg-muted', 'bg-surface'],
    ['fg-muted', 'bg-page'],
    ['brand-primary', 'bg-surface'],
    ['fg-on-brand', 'brand-primary'],
    ['fact-accent', 'fact-bg'],
    ['persona-accent', 'persona-bg'],
    ['warn-text', 'warn-bg'],
    ['unverified-text', 'unverified-bg'],
    ['heat-high-fg', 'heat-high-bg'],
    ['heat-mid-fg', 'heat-mid-bg'],
    ['heat-low-fg', 'heat-low-bg'],
  ]

  for (const [fg, bg] of darkPairs) {
    it(`暗色：--${fg} on --${bg} ≥ 4.5:1`, () => {
      const ratio = contrastRatio(
        resolveColor(fg, darkRaw, lightRaw),
        resolveColor(bg, darkRaw, lightRaw),
      )
      expect(ratio, `ratio=${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5)
    })
  }
})
