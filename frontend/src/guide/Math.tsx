import { useEffect, useState } from 'react'
import { getLoadedKatex, loadKatex, renderMath, type Katex } from './katex'

/**
 * KaTeX 只在右栏导览里用（PDF.js 文本层不受影响）。
 *  - 输出 MathML（output: 'mathml'）：不带 style 属性、不需要 KaTeX 字体与样式表，兼容 README 里的严格 CSP
 *    （style-src 'self'），也不会引入 KaTeX 自带的颜色。
 *  - 解析失败不用 KaTeX 的红色报错（#cc0000 是新颜色），改为显示 LaTeX 源码并用现有 warning Token 标出。
 *  - katex 按需动态加载，不进首屏包。
 */
function useKatex(): Katex | null {
  const [k, setK] = useState<Katex | null>(getLoadedKatex)
  useEffect(() => {
    if (k) return
    let alive = true
    void loadKatex().then((m) => alive && setK(() => m))
    return () => {
      alive = false
    }
  }, [k])
  return k
}

export function MathView({ tex, display }: { tex: string; display: boolean }) {
  const katex = useKatex()
  if (!katex) {
    // 加载中：先显示源码，避免布局跳动
    return display ? (
      <pre className="xw-math-src" data-math="loading">{tex}</pre>
    ) : (
      <code className="xw-math-src" data-math="loading">{tex}</code>
    )
  }
  const html = renderMath(katex, tex, display)
  if (html === null) {
    const title = '公式无法渲染，显示原始 LaTeX'
    return display ? (
      <pre className="xw-math-src xw-math-error" data-math="error" title={title}>
        {tex}
      </pre>
    ) : (
      <code className="xw-math-src xw-math-error" data-math="error" title={title}>
        {tex}
      </code>
    )
  }
  const Tag = display ? 'div' : 'span'
  // KaTeX 输出由它自己转义输入，trust:false 禁用 \href 等；这里只插入 MathML
  return <Tag className={display ? 'xw-math-display' : 'xw-math-inline'} data-math="ok" dangerouslySetInnerHTML={{ __html: html }} />
}
