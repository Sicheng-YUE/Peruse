import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Markdown } from './Markdown'

describe('guide/Markdown 与 MathView', () => {
  it('跳过原始 HTML（防脚本注入），外链带 noopener noreferrer，图片不发请求', () => {
    const { container } = render(
      <Markdown text={'正文 <script>window.__xss=1</script><b>raw</b> [链接](https://example.com) ![图1](https://example.com/a.png)'} />,
    )
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('[图1]')
    const link = screen.getByRole('link', { name: '链接' })
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('行内与独立 LaTeX 用 KaTeX 渲染为 MathML；非法公式降级为源码且不引入红色内联样式', async () => {
    const { container } = render(<Markdown text={'行内 $E=mc^2$ 与独立：\n\n$$\\frac{a}{b}$$\n\n非法：$\\notacommand{1}$'} />)
    await waitFor(() => {
      expect(container.querySelectorAll('[data-math="ok"]').length).toBe(2)
    })
    expect(container.querySelector('math')).not.toBeNull()
    const err = container.querySelector('[data-math="error"]')
    expect(err).not.toBeNull()
    expect(err?.textContent).toContain('\\notacommand{1}')
    expect(err?.getAttribute('style')).toBeNull()
  })

  it('被禁用的 KaTeX 命令（如 \\href）不使用 #cc0000 红色，改用已有 warning Token', async () => {
    const { container } = render(<Markdown text={'禁用：$\\href{https://example.com}{x}$'} />)
    await waitFor(() => {
      expect(container.querySelector('[data-math]')).not.toBeNull()
    })
    expect(container.innerHTML.toLowerCase()).not.toContain('#cc0000')
  })

  it('inline 模式不套 p 标签', () => {
    const { container } = render(<Markdown text="单行摘要" inline />)
    expect(container.querySelector('p')).toBeNull()
    expect(container.textContent).toBe('单行摘要')
  })

  it('不向 DOM 元素透传 react-markdown 的 node 属性', () => {
    const { container } = render(<Markdown text={'行内 `code` 与 [链接](https://example.com)'} />)
    expect(container.querySelector('[node]')).toBeNull()
  })
})
