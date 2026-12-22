import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { advanceRevealPos, commonPrefixLength, normalizeStreamText, snapMarkdownBoundary, stabilizePartialMarkdown } from './smooth-stream'

afterEach(() => vi.unstubAllGlobals())

describe('smooth-stream 自适应吐字与 Markdown 边界对齐', () => {
  it('流式积压越大速度越快，finishing 模式下大段文本也能平滑收尾', () => {
    const small = advanceRevealPos(0, 20, 16, false)
    const burst = advanceRevealPos(0, 200, 16, false)
    expect(small).toBeGreaterThan(1)
    expect(burst).toBeGreaterThan(small * 2)

    // 模拟 1200 字整段到达后在 finishing 模式下逐帧扫完，总耗时约 0.3s ~ 1.4s
    let pos = 0
    let frames = 0
    while (pos < 1200 && frames < 200) {
      pos = advanceRevealPos(pos, 1200, 16.6, true)
      frames++
    }
    expect(pos).toBe(1200)
    const elapsedMs = frames * 16.6
    expect(elapsedMs).toBeGreaterThan(300)
    expect(elapsedMs).toBeLessThan(1500)
  })

  it('单行优先切分与英文单词整词对齐，避免跨行遮罩错乱和单词半截顿挫', () => {
    const multiLine = '第一行结论\n第二行明细继续'
    // 越过换行时停在换行后，让下一段从第二行左缘起扫
    expect(snapMarkdownBoundary(multiLine, 0, 10)).toBe(6)

    const english = '已完成 execute-tests 校验'
    // 落在 execute-tests 中间时整词对齐
    expect(snapMarkdownBoundary(english, 0, 8)).toBe(english.indexOf(' 校验'))
  })

  it('不拆分 UTF-16 代理对，也不停在 ** 或行首标题/列表标记中间', () => {
    const emoji = '进度 🚀 完成'
    // 索引 4 落在 🚀 低代理位，应该自动对齐到完整 emoji 之后
    expect(snapMarkdownBoundary(emoji, 0, 4)).toBe(5)

    const bold = '处于 **stage** 中'
    expect(snapMarkdownBoundary(bold, 0, 4)).toBe(5)

    const heading = '正文\n### 主流程进度'
    expect(snapMarkdownBoundary(heading, 3, 5)).toBe(7)

    const bullet = '正文\n- 已完成'
    expect(snapMarkdownBoundary(bullet, 3, 4)).toBe(5)
  })

  it('遇到 Markdown 链接和引用角标时整段越过 URL，避免裸地址闪烁', () => {
    const withLink = '查看 [状态文件](/s/dataleap/run/r1) 详情'
    const bracketIdx = withLink.indexOf('](') + 2
    expect(snapMarkdownBoundary(withLink, 0, bracketIdx)).toBe(withLink.indexOf(')') + 1)

    const withCite = '已完成验证 [12] 结束'
    const citeMid = withCite.indexOf('[12]') + 2
    expect(snapMarkdownBoundary(withCite, 0, citeMid)).toBe(withCite.indexOf(']') + 1)
  })

  it('流式截断处临时闭合未完结的行内代码和粗体，且不干扰围栏代码块', () => {
    const full = '处于 **stage: release** 和 `run-1` 中'
    expect(stabilizePartialMarkdown('处于 **stage', full)).toBe('处于 **stage**')
    expect(stabilizePartialMarkdown('处于 **stage: release** 和 `run', full)).toBe('处于 **stage: release** 和 `run`')
    const fenced = '```ts\nconst x = `abc\n```'
    expect(stabilizePartialMarkdown('```ts\nconst x = `a', fenced)).toBe('```ts\nconst x = `a')
  })

  it('公共前缀与换行规范化正确处理 CRLF 和 reset', () => {
    expect(normalizeStreamText('a\r\nb\rc')).toBe('a\nb\nc')
    expect(commonPrefixLength('我去查一下。', '查到了：正常')).toBe(0)
    expect(commonPrefixLength('进度 🚀 A', '进度 🚀 B')).toBe(6)
  })

  it('Markdown 偏移追踪配合 renderGlintSlice 仅对活跃前沿包裹扫光 span，已落定正文零多余节点', async () => {
    vi.stubGlobal('location', new URL('http://app.test/personal'))
    vi.stubGlobal('history', { state: null, replaceState() {}, pushState() {} })
    vi.stubGlobal('window', { addEventListener() {}, scrollTo() {} })
    vi.stubGlobal('document', { querySelector: () => null })
    const { Markdown } = await import('../../lib/markdown')
    const { renderGlintSlice } = await import('./citation')

    const text = '目前处于 release 阶段\n\n- 已完成 execute-tests\n- 阻断原因说明'
    const tailStart = text.indexOf('阻断')
    const chunks = [
      { id: 1, start: tailStart, end: tailStart + 2, at: 100 },
      { id: 2, start: tailStart + 2, end: text.length, at: 130 },
    ]
    const sweepingHtml = renderToStaticMarkup(
      createElement(Markdown, {
        source: text,
        breaks: true,
        inline: (t, key, offset) => [renderGlintSlice(t, offset, chunks, key)],
      }),
    )
    expect(sweepingHtml).toContain('<span class="stw-stream-glint">阻断</span>')
    expect(sweepingHtml).toContain('<span class="stw-stream-glint">原因说明</span>')
    expect(sweepingHtml).not.toContain('<span class="stw-stream-glint">目前')

    // 全部落定后 chunks 为空，零扫光 DOM 开销
    const settledHtml = renderToStaticMarkup(
      createElement(Markdown, {
        source: text,
        breaks: true,
        inline: (t, key, offset) => [renderGlintSlice(t, offset, [], key)],
      }),
    )
    expect(settledHtml).not.toContain('stw-stream-glint')
  })
})
