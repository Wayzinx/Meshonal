import type { DataSource } from '../../api'
import type { NodeDetail, RunDetail, RunSummary } from '@meshonal/core'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../api', () => ({}))
vi.mock('../../lib/router', () => ({}))
import { findSampleSource } from './sample-actions'

function source(hasMajor = false) {
  return {
    runs: async () => [
      { runId: 'wrong', workflowId: 'other', startedAt: '2026-12-05', requirementId: 'req-other' },
      { runId: 'r1', workflowId: 'wf', startedAt: '2026-12-04', requirementId: 'REQ-001' },
    ] as RunSummary[],
    run: vi.fn(async () => ({ graph: { nodes: [{ id: 'loop/review', kind: 'review', status: 'succeeded' }] } }) as RunDetail),
    node: vi.fn(async () => ({ checkpoints: [{ role: 'reviewer', status: 'done', snapshot: {}, record: { issues: hasMajor ? [{ severity: 'major' }] : [] } }] }) as NodeDetail),
  } satisfies Pick<DataSource, 'runs' | 'run' | 'node'>
}

describe('回放采集入口', () => {
  const target = { kind: 'node', workflowId: 'wf', nodeId: 'loop/review' } as const

  it('只推荐本工作流和当前目标的评审快照，转义动态节点名', async () => {
    const ds = source()
    expect(await findSampleSource(ds, target)).toEqual({
      checkpoint: '/run/r1?node=loop%2Freview&dtab=checkpoints',
      defects: '/req/REQ-001?tab=defects',
    })
    expect(ds.run).toHaveBeenCalledTimes(1)
  })

  it('含严重问题的评审不推荐为无缺陷样本，技能和未知节点不乱链', async () => {
    const ds = source(true)
    expect(await findSampleSource(ds, target)).toEqual({ defects: '/req/REQ-001?tab=defects' })
    expect(await findSampleSource(ds, { ...target, nodeId: 'analyze' })).toEqual({})
    expect(await findSampleSource(ds, { kind: 'skill', name: 'review' })).toEqual({})
  })
})
