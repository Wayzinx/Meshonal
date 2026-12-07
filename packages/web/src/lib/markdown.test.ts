import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from './markdown'

describe('Markdown parseList 终止性回归', () => {
  it('多级嵌套列表包含多行缩进内容且缩进回退时不死循环', () => {
    const md = [
      '- 节点摘要',
      '  - 第 1 次 [failed]',
      '    - 结论: {',
      '      "note": "line1"',
      '    }',
      '  - 第 2 次 [succeeded]',
      '    - 最近思考: 正常结束',
      '- 下一个顶级项',
    ].join('\n')
    const html = renderToStaticMarkup(Markdown({ source: md, breaks: true }))
    expect(html).toContain('第 1 次')
    expect(html).toContain('第 2 次')
    expect(html).toContain('下一个顶级项')
  })

  it('不规则缩进（先深后浅）不会抛错或死循环', () => {
    const md = ['    - 深层项', '  - 浅层项', '- 顶层项'].join('\n')
    const html = renderToStaticMarkup(Markdown({ source: md }))
    expect(html).toContain('深层项')
    expect(html).toContain('浅层项')
    expect(html).toContain('顶层项')
  })
})
