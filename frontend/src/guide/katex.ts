/** KaTeX 按需加载与 MathML 渲染（说明见 Math.tsx） */
export type Katex = typeof import('katex').default
let katexPromise: Promise<Katex> | null = null
let katexLoaded: Katex | null = null

export function loadKatex(): Promise<Katex> {
  if (!katexPromise) {
    katexPromise = import('katex').then((m) => {
      katexLoaded = m.default
      return m.default
    })
  }
  return katexPromise
}

/** 把 LaTeX 渲染成 MathML 字符串；失败返回 null */
export function renderMath(katex: Katex, tex: string, display: boolean): string | null {
  try {
    return katex.renderToString(tex, {
      output: 'mathml',
      displayMode: display,
      throwOnError: true,
      trust: false,
      strict: 'ignore',
      errorColor: 'var(--xw-warning)',
    })
  } catch {
    return null
  }
}

export function getLoadedKatex(): Katex | null {
  return katexLoaded
}
