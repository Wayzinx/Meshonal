import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import { expect, it } from 'vitest'
import type { NodeContext } from '../types.js'
import workflow from '../../../../templates/workflows/meshonal-standard.workflow.js'
import { expandTask } from '../../../../templates/workflows/meshonal-standard.hooks.js'

it('作者版模板满足受限子集；除 M5 职责与依据外与示例一致', async () => {
  const source = await readFile(new URL('../../../../templates/workflows/meshonal-standard.workflow.ts', import.meta.url), 'utf8')
  const example = await readFile(new URL('../../../../examples/standard-delivery/workflows/meshonal-standard.workflow.ts', import.meta.url), 'utf8')
  const withoutCapture = (text: string) => text.replace(/, (?:references|checklist): \[[^\]]*\]/g, '')
  expect(withoutCapture(example)).toBe(withoutCapture(source))
  expect(withoutCapture(await readFile(new URL('../../../../examples/standard-delivery/workflows/meshonal-standard.hooks.ts', import.meta.url), 'utf8')))
    .toBe(withoutCapture(await readFile(new URL('../../../../templates/workflows/meshonal-standard.hooks.ts', import.meta.url), 'utf8')))
  const reviews = workflow.nodes.filter(node => node.kind === 'review')
  expect(reviews.find(node => node.id === 'review-prd')?.references).toEqual(['spec/clarify.md'])
  expect(reviews.find(node => node.id === 'review-design')?.references).toEqual(['spec/prd.md'])
  expect(reviews.find(node => node.id === 'review-cases')?.references).toEqual(['spec/prd.md', 'design/contracts*'])
  expect(reviews.every(node => node.reviewers.every(reviewer => reviewer.checklist && reviewer.checklist.length >= 3 && reviewer.checklist.length <= 5))).toBe(true)
  const file = ts.createSourceFile('meshonal-standard.workflow.ts', source, ts.ScriptTarget.Latest, true)
  const exported = file.statements.find(ts.isExportAssignment)!
  expect(ts.isCallExpression(exported.expression)).toBe(true)
  const call = exported.expression as ts.CallExpression
  expect(call.expression.getText(file)).toBe('defineWorkflow')
  const object = call.arguments[0] as ts.ObjectLiteralExpression
  expect(ts.isObjectLiteralExpression(object)).toBe(true)
  function prop(object: ts.ObjectLiteralExpression, key: string) {
    return (object.properties.find((item) => item.name?.getText(file) === key) as ts.PropertyAssignment).initializer
  }
  expect(ts.isArrayLiteralExpression(prop(object, 'stages'))).toBe(true)
  const constructors = new Set(['agent', 'script', 'gate', 'human', 'judge', 'loop', 'planner', 'review', 'subflow'])
  function check(nodes: ts.Expression) {
    expect(ts.isArrayLiteralExpression(nodes)).toBe(true)
    for (const node of (nodes as ts.ArrayLiteralExpression).elements) {
      expect(ts.isCallExpression(node)).toBe(true)
      const call = node as ts.CallExpression
      expect(constructors.has(call.expression.getText(file))).toBe(true)
      const object = call.arguments[0] as ts.ObjectLiteralExpression
      expect(ts.isObjectLiteralExpression(object)).toBe(true)
      if (call.expression.getText(file) === 'loop') check(prop(object, 'body'))
    }
  }
  check(prop(object, 'nodes'))
  expect(workflow.nodes.filter((node) => node.kind === 'review').map((node) => node.id))
    .toEqual(['review-prd', 'review-design', 'review-cases', 'review-scripts'])
})


it('fix-code 只内联路由给自己的失败项，证据与历史判决按需取', async () => {
  const loop = workflow.nodes.find(n => n.id === 'dev-test-loop')
  if (loop?.kind !== 'loop') throw new Error('缺少研发测试循环')
  const fix = loop.body.find(n => n.id === 'fix-code')
  if (fix?.kind !== 'agent' || typeof fix.prompt !== 'function') throw new Error('缺少修复任务')
  expect(fix.inputs).toEqual([{ path: 'evidence/**', inline: false }, { path: 'reports/verdicts/**', inline: false }])
  const resultOf = () => ({ routed: { 'fix-code': ['C1'] }, verdicts: [
    { subject: 'C1', rationale: '边界值错误', evidence: ['evidence/C1/result.json'], fixHint: '核对解析分支' },
    { subject: 'C2', rationale: '测试定位错误', evidence: [] },
  ] })
  const prompt = await fix.prompt({ resultOf } as unknown as NodeContext)
  expect(prompt).toContain('禁止改用例与测试'); expect(prompt).toContain('tasks/repair.diff')
  expect(prompt).toContain('C1：边界值错误'); expect(prompt).toContain('evidence/C1/result.json'); expect(prompt).toContain('核对解析分支')
  expect(prompt).not.toContain('C2')
})

it('规划条目的任务说明渲染进实现节点：目标走 goal，文件、上下文、范围外、完成判据进提示词，没写的项不出现', () => {
  const [code] = expandTask({ key: 'T1', title: '下单接口', params: { goal: '重复下单幂等', paths: ['src/order.ts'], context: 'design/contracts.json 的 createOrder', done: ['重复请求返回同一订单号', '单测覆盖并发'], outOfScope: '不改支付回调' } })
  expect(code).toMatchObject({ goal: '重复下单幂等', prompt: ['实现任务 T1「下单接口」，仓库 app。', '要改的文件：src/order.ts', '相关上下文：design/contracts.json 的 createOrder', '不在本任务范围：不改支付回调',
    '完成判据：', '- 重复请求返回同一订单号', '- 单测覆盖并发', '在 tasks/T1.md 写改动说明与逐条对应完成判据的自测证据，并把本任务统一 diff 写到 tasks/T1.diff。'].join('\n') })
  expect(expandTask({ key: 'T2', title: '改文案' })[0]).toMatchObject({ goal: '实现任务并提供改动与自测证据',
    prompt: '实现任务 T2「改文案」，仓库 app。\n在 tasks/T2.md 写改动说明与自测证据，并把本任务统一 diff 写到 tasks/T2.diff。' })
})
