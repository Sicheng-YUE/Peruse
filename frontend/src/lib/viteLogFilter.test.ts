import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  isTailwindCssSourcemapNoise,
  shouldDropBuildLog,
  TAILWIND_SOURCEMAP_MESSAGE,
  TAILWIND_SOURCEMAP_SUFFIX,
} from '../../vite.logFilter.ts'

const ENTRY = '/repo/frontend/src/index.css'
// 实际构建日志（rolldown，vite 8）里的原文
const REAL_MESSAGE =
  "[SOURCEMAP_BROKEN] Sourcemap is likely to be incorrect: a plugin (@tailwindcss/vite:generate:build) was used to transform files, but didn't generate a sourcemap for the transformation. Consult the plugin documentation for help: https://rolldown.rs/guide/troubleshooting#warning-sourcemap-is-likely-to-be-incorrect\n"
const base = { code: 'SOURCEMAP_BROKEN', plugin: '@tailwindcss/vite:generate:build', message: REAL_MESSAGE }

describe('构建日志过滤只吞 Tailwind 入口样式的 sourcemap 警告（复核建议改）', () => {
  it('入口样式（含 ?query）被过滤', () => {
    expect(isTailwindCssSourcemapNoise({ ...base, id: ENTRY }, ENTRY)).toBe(true)
    expect(isTailwindCssSourcemapNoise({ ...base, id: `${ENTRY}?direct` }, ENTRY)).toBe(true)
  })

  it('别的 .css、node_modules 里的 .css、同名但不同目录的文件不过滤', () => {
    for (const id of ['/repo/frontend/src/other.css', '/repo/frontend/node_modules/x/index.css', '/elsewhere/src/index.css', `${ENTRY}.map`]) {
      expect(isTailwindCssSourcemapNoise({ ...base, id }, ENTRY)).toBe(false)
    }
  })

  it('别的告警码、别的插件、没有 id 不过滤', () => {
    expect(isTailwindCssSourcemapNoise({ ...base, code: 'EVAL', id: ENTRY }, ENTRY)).toBe(false)
    expect(isTailwindCssSourcemapNoise({ ...base, plugin: 'vite:css', id: ENTRY }, ENTRY)).toBe(false)
    expect(isTailwindCssSourcemapNoise({ ...base }, ENTRY)).toBe(false)
  })

  it('文案必须是这一告警的固定文案（复验：按 message 精确匹配）', () => {
    expect(REAL_MESSAGE.startsWith(TAILWIND_SOURCEMAP_MESSAGE)).toBe(true)
    expect(isTailwindCssSourcemapNoise({ ...base, id: ENTRY, message: undefined }, ENTRY)).toBe(false)
    expect(
      isTailwindCssSourcemapNoise({ ...base, id: ENTRY, message: '[SOURCEMAP_BROKEN] Sourcemap is likely to be incorrect: something else' }, ENTRY),
    ).toBe(false)
  })
})

describe('只过滤 warn 级、整条文案（正文 + 尾缀）精确匹配（F2 遗留项）', () => {
  const noise = { ...base, id: ENTRY }

  it('整条文案 = 正文 + 固定尾缀（末尾可有一个换行）', () => {
    expect(REAL_MESSAGE).toBe(`${TAILWIND_SOURCEMAP_MESSAGE}${TAILWIND_SOURCEMAP_SUFFIX}\n`)
    expect(isTailwindCssSourcemapNoise({ ...noise, message: TAILWIND_SOURCEMAP_MESSAGE + TAILWIND_SOURCEMAP_SUFFIX }, ENTRY)).toBe(true)
  })

  it('只有正文、尾缀被改、尾缀后多出内容、多个换行都不过滤', () => {
    for (const message of [
      TAILWIND_SOURCEMAP_MESSAGE,
      `${TAILWIND_SOURCEMAP_MESSAGE} Consult the plugin documentation for help: https://example.com/other`,
      `${TAILWIND_SOURCEMAP_MESSAGE}${TAILWIND_SOURCEMAP_SUFFIX} and something else`,
      `${TAILWIND_SOURCEMAP_MESSAGE}${TAILWIND_SOURCEMAP_SUFFIX}\n\n`,
      ` ${TAILWIND_SOURCEMAP_MESSAGE}${TAILWIND_SOURCEMAP_SUFFIX}`,
    ]) {
      expect(isTailwindCssSourcemapNoise({ ...noise, message }, ENTRY)).toBe(false)
    }
  })

  it('warn 级才过滤；error / info / debug 级即使内容相同也放行', () => {
    expect(shouldDropBuildLog('warn', noise, ENTRY)).toBe(true)
    for (const level of ['error', 'info', 'debug']) expect(shouldDropBuildLog(level, noise, ENTRY)).toBe(false)
  })

  it('vite.config 的 onLog 接线：error 级交给 handler，warn 级噪声被吞，其他 warn 照常', async () => {
    const { default: factory } = await import('../../vite.config.ts')
    const config = typeof factory === 'function' ? await factory({ mode: 'production', command: 'build' }) : factory
    const onLog = config.build?.rolldownOptions?.onLog as (level: string, log: object, handler: (l: string, g: object) => void) => void
    const realEntry = resolve(import.meta.dirname, '../index.css')
    const handler = vi.fn()
    const log = { ...base, id: realEntry }
    onLog('warn', log, handler)
    expect(handler).not.toHaveBeenCalled()
    onLog('error', log, handler)
    expect(handler).toHaveBeenCalledWith('error', log)
    const other = { ...base, id: realEntry, code: 'EVAL' }
    onLog('warn', other, handler)
    expect(handler).toHaveBeenCalledWith('warn', other)
  })
})
