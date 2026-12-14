import type { ComponentProps } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkMath from 'remark-math'
import { MathView } from './Math'

/**
 * 导览正文：Markdown + LaTeX（契约「内容以 Markdown 和 LaTeX 交付，渲染时关闭任意 HTML 执行」）。
 *  - skipHtml：原始 HTML 一律丢弃，不渲染、不执行；
 *  - remark-math 把 $…$ / $$…$$ 交给 MathView（KaTeX MathML）；
 *  - 链接新窗口打开并去掉 opener / referrer；图片不渲染（导览不需要外链图片，也避免向外发请求）。
 */
const components: Components = {
  code({ className, children, node: _node, ...rest }) {
    const cls = className ?? ''
    const text = String(children ?? '').replace(/\n$/, '')
    if (cls.includes('math-display')) return <MathView tex={text} display />
    if (cls.includes('math-inline')) return <MathView tex={text} display={false} />
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    )
  },
  pre({ children, node, ...rest }) {
    // 独立公式由 code 渲染成 div，外面不再套 pre
    const first = node?.children?.[0]
    if (first && first.type === 'element' && String((first.properties?.className as string[] | undefined)?.join(' ') ?? '').includes('math-display')) {
      return <>{children}</>
    }
    return <pre {...rest}>{children}</pre>
  },
  a({ children, href, node: _node, ...rest }) {
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    )
  },
  img({ alt }) {
    return <span className="text-fg-muted">[{alt || '图片'}]</span>
  },
}

export function Markdown({ text, className, inline = false }: { text: string; className?: string; inline?: boolean }) {
  const comps: Components = inline ? { ...components, p: ({ children }: ComponentProps<'p'>) => <>{children}</> } : components
  return (
    <div className={['xw-md', inline ? 'xw-md-inline' : '', className ?? ''].join(' ').trim()}>
      <ReactMarkdown remarkPlugins={[remarkMath]} skipHtml components={comps}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
