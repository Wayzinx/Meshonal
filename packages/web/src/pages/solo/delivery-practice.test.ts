import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DeliveryPractice } from './delivery-practice.js'
import { newPractice, practiceEvidence, practiceReducer } from './delivery-practice-state.js'
import { QuickStart } from './quick-start.js'

const source = vi.hoisted(() => ({ mock: false }))
vi.mock('../../api', () => ({ useSource: () => source }))
vi.mock('../../components/ui', () => ({
  Dialog: ({ description, children }: { description: string; children: ReactNode }) => createElement('div', {}, description, children),
}))
vi.mock('../../lib/router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => createElement('a', { href: to }, children),
}))

function play(...actions: Parameters<typeof practiceReducer>[1][]) {
  return actions.reduce(practiceReducer, newPractice)
}

describe('本地交付练习', () => {
  it.each([true, false])('保留只读示例、实际入口与无需模型的练习说明，mock=%s', (mock) => {
    source.mock = mock
    const html = renderToStaticMarkup(createElement(QuickStart, { onClose() {} }))
    expect(html).toContain('本地练习，无需模型')
    expect(html).toContain('/req/REQ-004?mock=1')
    expect(html).toContain(mock ? '/personal?drawer=guide&amp;mock=0' : '/personal?drawer=devices')
    expect(html).toContain('/steward?room=team')
    expect(html).toContain('/eval?tab=suites')
  })

  it('无需配置或数据源，直接显示个人选材和可展开的实际入口', () => {
    const html = renderToStaticMarkup(createElement(DeliveryPractice, { children: '真实入口' }))
    expect(html).toContain('从个人会话里挑选材料')
    expect(html).toContain('预览分享范围')
    expect(html).toContain('真实入口')
    expect(html).toContain('aria-expanded="false"')
    expect(html.match(/type="checkbox"/g)).toHaveLength(3)
  })

  it('需要先选标准，分享预览排除私人对话后才可运行', () => {
    expect(play('brief', 'review', 'run').step).toBe('pick')
    expect(play('private', 'review', 'run').step).toBe('share')
    expect(play('private', 'review', 'edit', 'private', 'review', 'run').step).toBe('gate')
  })

  it('不把缺少重试证据算作通过，打回后回到选材补证', () => {
    const missing = play('sample', 'review', 'run', 'approve')
    expect(missing.step).toBe('gate')
    expect(missing.notice).toContain('补齐重试样本')
    expect(practiceEvidence(missing)[1].status).toBe('缺证')
    const back = practiceReducer(missing, 'reject')
    expect(back.step).toBe('pick')
    expect(back.selected.sample).toBe(false)
    expect(play('sample', 'review', 'run', 'reject', 'sample', 'review', 'run').step).toBe('gate')
  })

  it('失败时拦住准出，修复后对同一张券复测，再审批才能交付', () => {
    const first = play('review', 'run', 'approve')
    expect(first.step).toBe('gate')
    expect(first.notice).toContain('重复提醒')
    expect(practiceEvidence(first)[1].detail).toContain('实发 2 条')
    const repair = practiceReducer(first, 'reject')
    expect(repair.step).toBe('repair')
    expect(practiceReducer(repair, 'approve').step).toBe('repair')
    const fixed = practiceReducer(repair, 'rerun')
    expect(fixed.selected).toEqual(first.selected)
    expect(practiceEvidence(fixed)[1].detail).toContain('实发 1 条')
    expect(practiceReducer(fixed, 'reject').notice).toContain('两项都已通过')
    const done = practiceReducer(fixed, 'approve')
    expect(done.step).toBe('done')
    expect(practiceReducer(done, 'restart')).toEqual(newPractice)
  })

  it('不能跳过分享确认或未打回就直接执行修复版', () => {
    expect(play('run', 'approve', 'rerun')).toEqual(newPractice)
    expect(play('review', 'run', 'rerun', 'approve').version).toBe(1)
  })
})
