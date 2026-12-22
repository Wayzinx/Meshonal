import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ToolRecord, toolRecord } from './tool-record.js'

const render = (value: unknown) => renderToStaticMarkup(createElement(ToolRecord, { label: '返回', value }))

describe('工具调用记录', () => {
  it('11391 字符的返回显示首尾，总数和省略数明确，展开和复制保留中间内容', () => {
    const start = '开始检查\n'.padEnd(3000, '甲')
    const middle = '中间日志'.padEnd(5391, '乙')
    const end = '\n失败，退出码为 1'.padStart(3000, '丙')
    const value = start + middle + end
    expect(toolRecord(value)).toMatchObject({ text: value, original: value, head: start, tail: end, omitted: 5391, total: 11391, truncated: false })
    const html = render(value)
    expect(html).toContain('共 11391 字符')
    expect(html).toContain('预览省略中间 5391 字符')
    expect(html).toContain('开始检查')
    expect(html).toContain('失败，退出码为 1')
    expect(html).not.toContain('中间日志')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('展开记录')
    expect(html).toContain('到末尾')
    expect(html).toContain('复制已记录的返回')
    expect(html).not.toContain('只显示开头')
  })

  it('按 Unicode 码点切分，中文和表情恰好落在两个边界时不会拆开', () => {
    const value = '中'.repeat(2999) + '🚀' + '藏' + '𠮷' + '文'.repeat(2999)
    const preview = toolRecord(value)
    expect(preview.total).toBe(6001)
    expect(preview.omitted).toBe(1)
    expect(preview.head.endsWith('🚀')).toBe(true)
    expect(preview.tail.startsWith('𠮷')).toBe(true)
  })

  it('6000 字符以内直接显示，JSON 缩进展示，复制时保留记录的字面值和脱敏标记', () => {
    const value = '测'.repeat(5999) + '🌿'
    expect(render(value)).toContain(value)
    expect(render(value)).not.toContain('展开记录')
    const data = '{"id":"[REDACTED]","size":1}'
    expect(toolRecord(data)).toMatchObject({ original: data, text: '{\n  "id": "[REDACTED]",\n  "size": 1\n}', omitted: 0 })
    expect(toolRecord({ ok: false }).original).toBe('{\n  "ok": false\n}')
    expect(toolRecord(null).text).toBe('null')
  })

  it('截断的 JSON 原样保留，区分记录本身的截断和界面预览', () => {
    const value = '{"log":"'.padEnd(20000, '字') + '…'
    const result = toolRecord(value)
    expect(result.original).toEqual(value)
    expect(result.tail.endsWith('…')).toBe(true)
    expect(result.truncated).toBe(true)
    expect(render(value)).toContain('上游已截断')
    expect(render(value)).toContain('预览省略中间 14001 字符')
    expect(render('仍在处理…')).not.toContain('上游已截断')
  })

  it.each([
    { value: '部分输出\n… (输出已截断)' },
    { value: '开头\n[Meshonal 记录已截断，原文 150000 字节，仅保留首尾]\n结尾' },
    { value: { text: '头\n[Meshonal 记录已截断，原文 180000 字节，仅保留首尾]\n尾' } },
    { value: 'Warning: truncated output (original token count: 12000)\n开头…末尾' },
    { value: { content: '当前 20 行', truncated: true } },
    { value: '{"sourceTruncated":true}' },
  ])('上游已标记截断时，即使短记录也说明范围', ({ value }) => {
    expect(render(value)).toContain('查看和复制仅限已记录的部分')
    expect(render(value)).not.toContain('展开记录')
  })
})
