import { describe, expect, it } from 'vitest'
import type { ArtifactListItem, RequirementGoalView } from '@meshonal/core'
import { acceptBlocker, criterionRows, evidenceOptions, evidenceVersion, missingRows, namedEvidence } from './acceptance'

const artifact = (path: string, kind: ArtifactListItem['kind'], patch: Partial<ArtifactListItem> = {}) =>
  ({ path, kind, mediaType: 'text/markdown', versions: [{ version: 1, sha256: 'a' }, { version: 2, sha256: 'b' }], ...patch }) as unknown as ArtifactListItem
const goal = (patch: Partial<RequirementGoalView>) => ({ legacy: false, criteria: [], evidenceIssues: [], ...patch }) as unknown as RequirementGoalView
const criterion = (id: string, text: string, evidence = 0) => ({ id, text, required: true, status: evidence ? 'met' : 'pending', evidence: Array.from({ length: evidence }, () => ({ path: 'a.md', version: 1 })) }) as never

describe('验收标准', () => {
  it('目标还没建立时直接列出描述里解析的草稿；自动补的占位项不当成标准', () => {
    expect(criterionRows(goal({ legacy: true, draft: [{ id: 'AC-1', text: '能导出', required: true }] }))).toMatchObject([{ id: 'AC-1', status: 'pending', evidence: [] }])
    expect(criterionRows(goal({ criteria: [criterion('AC-1', '完成目标：导出')] }))).toEqual([])
  })
  it('证据失效的原因挂在对应那一条上，这一条重新算作缺证据', () => {
    const rows = criterionRows(goal({ criteria: [criterion('AC-1', '能导出', 1), { ...(criterion('AC-2', '不乱码', 1) as object), status: 'unmet' } as never], evidenceIssues: ['AC-2 的证据 a.md v1 已失效'] }))
    expect(rows.map((row) => row.issue)).toEqual([undefined, '证据 a.md v1 已失效'])
    expect(missingRows(rows).map((row) => row.id)).toEqual(['AC-2'])
  })
})

describe('登记证据的推荐', () => {
  const list = [artifact('spec/spec.md', 'spec'), artifact('evidence/run.json', 'evidence'), artifact('design/plan.md', 'design', { final: { version: 1 } as never }), artifact('reports/matrix.md', 'report'), artifact('old.md', 'report', { versions: [{ version: 1, sha256: '' }] as never })]
  it('标准里点名的在最前，其次最终版和报告类，撤回的不出现', () => {
    expect(evidenceOptions('矩阵写进 matrix.md', list).map((item) => item.path)).toEqual(['reports/matrix.md', 'design/plan.md', 'evidence/run.json', 'spec/spec.md'])
    expect(namedEvidence('矩阵写进 matrix.md', list).map((item) => item.path)).toEqual(['reports/matrix.md'])
  })
  it('定了最终版就登记最终版，否则登记最新一版', () => {
    expect([evidenceVersion(list[2]!), evidenceVersion(list[0]!)]).toEqual([1, 2])
  })
})

it('接受交付：缺证据的要逐项担保，担保或不准出时必须写原因', () => {
  const missing = [{ id: 'AC-2' }] as never
  const base = { missing, waived: [] as string[], note: '', releaseBlocked: false }
  expect(acceptBlocker(base)).toBe('AC-2 还没有证据')
  expect(acceptBlocker({ ...base, waived: ['AC-2'] })).toContain('原因')
  expect(acceptBlocker({ ...base, waived: ['AC-2'], note: '线下看过' })).toBeUndefined()
  expect(acceptBlocker({ ...base, missing: [], releaseBlocked: true })).toContain('不准出')
  expect(acceptBlocker({ ...base, missing: [] })).toBeUndefined()
})
