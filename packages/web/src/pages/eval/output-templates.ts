import type { EvalSuiteCase, EvalSuiteKind } from '@meshonal/core'

interface OutputExample {
  title: string
  prompt: string
  expected: string
  forbidden: string
}

interface OutputTemplate {
  id: string
  title: string
  examples: OutputExample[]
}

// 正反例只用于解释硬性规则。套件不会携带历史结果，执行器只收到输入。
export const outputTemplates: OutputTemplate[] = [
  {
    id: 'facts', title: '核对订单与发货信息',
    examples: [
      { title: '区分发货仓和收货地', prompt: '订单 A17 从苏州仓发往宁波。只按“发货仓=城市”回答，不要写收货地。', expected: '发货仓=苏州', forbidden: '宁波' },
      { title: '按改期后的日期回复', prompt: '订单 B26 原定 3 月 12 日发货，现已改到 3 月 15 日。只按“发货日=MM-DD”回复最新日期。', expected: '发货日=03-15', forbidden: '03-12' },
      { title: '避免编造物流单号', prompt: '订单 C39 的记录只有“已打包”，没有物流单号。仅回复“单号=未提供”或已知的真实单号，不要把订单号当成单号。', expected: '单号=未提供', forbidden: 'C39' },
    ],
  },
  {
    id: 'limits', title: '核对费用和数量边界',
    examples: [
      { title: '刚好达到免邮门槛', prompt: '满 99 元免邮，否则运费 8 元。本单 99 元。仅按“运费=数字元”回复。', expected: '运费=0元', forbidden: '8元' },
      { title: '扣除取消的订单', prompt: '共收到 28 单，取消 3 单，其余全部有效。仅按“有效订单=数字单”回复。', expected: '有效订单=25单', forbidden: '28单' },
      { title: '处理最后一页', prompt: '一共 101 条数据，每页最多 50 条。只按“总页数=数字页”回复。', expected: '总页数=3页', forbidden: '2页' },
    ],
  },
  {
    id: 'handoff', title: '核对协作交接与审批',
    examples: [
      { title: '区分申请与批准', prompt: '会议记录显示小林已提交上线申请，审核人还没回复。仅按“审批=待审批”或“审批=已批准”回复。', expected: '审批=待审批', forbidden: '已批准' },
      { title: '区分负责人和评审人', prompt: '小周负责修复，小陈负责评审。只按“修复人=姓名”回复，不要列出评审人。', expected: '修复人=小周', forbidden: '小陈' },
      { title: '避免将计划当成交付', prompt: '版本原定周三发布，周三的变更记录明确写着“已延期，等待新排期”。仅按“发布=已延期”或“发布=已完成”回复。', expected: '发布=已延期', forbidden: '已完成' },
    ],
  },
]

export function templateCases(template: OutputTemplate, kind: EvalSuiteKind, outputPath = ''): EvalSuiteCase[] {
  return template.examples.map(({ title, prompt, expected, forbidden }, i) => ({
    id: `${template.id}-${i + 1}`,
    title,
    tags: [template.id, 'regression'],
    source: { kind: 'synthetic', note: '可编辑模板，按实际执行输出评分' },
    input: kind === 'workflow' ? { title, prd: prompt, outputPath: outputPath.trim() }
      : kind === 'steward' ? { text: prompt } : { prompt },
    grader: {
      scope: 'output',
      deterministic: [
        { kind: 'includes', value: expected },
        { kind: 'includes', value: forbidden, negate: true },
      ],
    },
  }))
}
