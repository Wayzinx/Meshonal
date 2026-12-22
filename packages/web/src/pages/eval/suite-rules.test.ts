import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HybridGraderSpec } from '@meshonal/core'
import { expect, it } from 'vitest'
import { CaseExpectation } from './case-expectation'
import { expectedText, needsWorkflowPrd, parseRuleJson, previewTextChecks, ruleCoverage, ruleIssue, withExpectedText } from './suite-rules'

const trajectory = { trajectory: [{ kind: 'max_tool_errors', max: 0 }] } satisfies HybridGraderSpec
const source = { kind: 'trace', traceId: 'frozen' } as const

it('轨迹回流默认需要输出期望，手工轨迹专测可以保留原语义', () => {
  expect(ruleCoverage(trajectory).processOnly).toBe(true)
  expect(ruleCoverage(trajectory, source).pending).toBe(true)
  expect(ruleCoverage(trajectory, { kind: 'defect', traceId: 't' }).pending).toBe(true)
  expect(ruleIssue(trajectory, source)).toContain('期望输出')
  expect(ruleIssue({ scope: 'trajectory', ...trajectory }, source)).toBeUndefined()
  expect(ruleIssue({ scope: 'output', ...trajectory }, source)).toContain('期望输出')
})

it('补输出期望后保持原始轨迹和高级规则，编辑既有文本检查不丢元数据', () => {
  const g: HybridGraderSpec = {
    ...trajectory,
    scope: 'trajectory',
    deterministic: [{ kind: 'includes', value: '不能出现', negate: true, hard: false }],
    runJudgeOnFail: true,
  }
  const updated = withExpectedText(g, '订单')
  expect(updated.scope).toBe('output')
  expect(updated.trajectory).toEqual(trajectory.trajectory)
  expect(updated.runJudgeOnFail).toBe(true)
  expect(ruleIssue(updated, source)).toBeUndefined()
  expect(expectedText(updated)).toBe('订单')
  expect(g.deterministic).toHaveLength(1)
  const changed = withExpectedText({ deterministic: [{ kind: 'includes', value: 'old', id: 'frozen', caseInsensitive: true }] }, 'new')
  expect(changed.deterministic).toEqual([{ kind: 'includes', value: 'new', id: 'frozen', caseInsensitive: true }])
  expect(ruleCoverage(withExpectedText(updated, ''), source).pending).toBe(true)
})

it('空断言、软断言、空白期望和互相矛盾的范围不能作为有效规则', () => {
  expect(ruleIssue({})).toContain('硬性检查')
  expect(ruleIssue({ deterministic: [{ kind: 'includes', value: 'ok', hard: false }] })).toContain('硬性检查')
  expect(ruleIssue(withExpectedText({}, '  '))).toContain('不能为空')
  expect(ruleIssue({ ...withExpectedText(trajectory, 'ok'), scope: 'trajectory' })).toContain('只检查过程')
  for (const value of [null, [], { trajectory: {} }, { deterministic: [null] }, { rubric: {} }, { scope: 'other' }]) {
    expect(() => parseRuleJson(JSON.stringify(value))).toThrow()
  }
})

it('无须编辑 JSON 即可补期望，也能展开完整输入和评分规则', () => {
  const html = renderToStaticMarkup(createElement(CaseExpectation, {
    suiteKind: 'steward', inputJson: '{"text":"订单状态"}', graderJson: JSON.stringify(trajectory), source,
    onInput: () => {}, onGrader: () => {},
  }))
  expect(html).toContain('订单状态')
  expect(html).toContain('期望输出包含')
  expect(html).toContain('只检查执行过程')
  expect(html).toContain('高级模式')
  expect(html).not.toContain('checked=""')
})

it('工作流回流缺少可复现输入时提示补原始需求', () => {
  expect(needsWorkflowPrd('workflow', { runId: 'r' }, source)).toBe(true)
  expect(needsWorkflowPrd('workflow', { prd: '  ' }, source)).toBe(true)
  expect(needsWorkflowPrd('workflow', { prd: '验证输出' }, source)).toBe(false)
  expect(needsWorkflowPrd('steward', { text: '帮我查询进度' }, source)).toBe(false)
})

it('本地试验同时提示正反例，空样例不给结论，不运行其他检查', () => {
  const rules: HybridGraderSpec = { deterministic: [
    { kind: 'includes', value: 'Ready', caseInsensitive: true },
    { kind: 'includes', value: '已批准', negate: true },
    { kind: 'includes', value: 'optional', hard: false },
    { kind: 'field_assert', path: 'status', op: 'equals', value: 'ok' },
  ] }
  const match = (text: string) => previewTextChecks(rules, text).map(r => r.matched)
  expect(match('  ')).toEqual([undefined, undefined])
  expect(match('ready')).toEqual([true, true])
  expect(match('READY 已批准')).toEqual([true, false])
  expect(match('已批准')).toEqual([false, false])
})
