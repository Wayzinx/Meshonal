import { describe, expect, it } from 'vitest'
import { gradeOutput } from '@meshonal/core'
import { outputTemplates, templateCases } from './output-templates'
import { expectedText, ruleIssue, withExpectedText } from './suite-rules'

describe('从输出模板生成回归用例', () => {
  it('各场景都能直接检查实际输出，答错、空答、混入反例均失败', async () => {
    for (const template of outputTemplates) {
      const cases = templateCases(template, 'steward')
      expect(new Set(cases.map(c => c.input.text)).size).toBe(cases.length)
      for (const [i, c] of cases.entries()) {
        expect(c).not.toHaveProperty('trials')
        expect(ruleIssue(c.grader)).toBeUndefined()
        const { expected, forbidden } = template.examples[i]!
        expect(expectedText(c.grader, true)).toBe(forbidden)
        expect(expectedText(withExpectedText(c.grader, '已改', true))).toBe(expected)
        expect((await gradeOutput({ text: expected }, c.grader)).outcome).toBe('pass')
        for (const text of ['', forbidden, '完成', expected + '，' + forbidden]) {
          expect((await gradeOutput({ text }, c.grader)).outcome).toBe('fail')
        }
      }
    }
  })

  it('按执行器分别传入任务、管家问题和工作流实际交付物路径', () => {
    const template = outputTemplates[0]!
    const prompt = template.examples[0]!.prompt
    for (const kind of ['node', 'skill'] as const) expect(templateCases(template, kind)[0]!.input).toEqual({ prompt })
    expect(templateCases(template, 'steward')[0]!.input).toEqual({ text: prompt })
    expect(templateCases(template, 'workflow', ' report/out.md ')[0]!.input).toMatchObject({ prd: prompt, outputPath: 'report/out.md' })
  })
})
