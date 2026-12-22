import { describe, expect, it } from 'vitest'
import { stageSpans } from './stage-span'

const stages = ['cases', 'execute', 'bug', 'monitor', 'retest', 'release']
const dep = (from: string, to: string) => ({ from, to, kind: 'dep' as const })

describe('节点归到哪些阶段', () => {
  it('循环没写阶段时横跨里面步骤的阶段；步骤仍归各自的阶段', () => {
    const spans = stageSpans(
      [{ id: 'execute', stage: 'execute' }, { id: 'loop' }, { id: 'loop/bug', stage: 'bug', parent: 'loop' }, { id: 'loop/watch', stage: 'monitor', parent: 'loop' }, { id: 'loop/retest', stage: 'retest', parent: 'loop' }, { id: 'release', stage: 'release' }],
      [dep('execute', 'loop'), dep('loop/bug', 'loop/watch'), dep('loop/watch', 'loop/retest'), dep('loop', 'release')], stages)
    expect(spans.get('loop')).toEqual([2, 4])
    expect(spans.get('loop/watch')).toEqual([3, 3])
  })

  it('循环自己写了阶段就用它，不看里面的步骤', () => {
    expect(stageSpans([{ id: 'loop', stage: 'execute' }, { id: 'loop/a', stage: 'retest', parent: 'loop' }], [], stages).get('loop')).toEqual([1, 1])
  })

  it('没写阶段的步骤跟最近的上游，没有上游跟最近的下游，隔着同样没写的也能找到', () => {
    const spans = stageSpans([{ id: 'first' }, { id: 'a', stage: 'execute' }, { id: 'b' }, { id: 'c' }, { id: 'd', stage: 'release' }], [dep('first', 'a'), dep('a', 'b'), dep('b', 'c'), dep('c', 'd')], stages)
    expect(['first', 'b', 'c'].map((id) => spans.get(id))).toEqual([[1, 1], [1, 1], [1, 1]])
  })

  it('打回和判决路由不算上下游；循环里孤立的步骤跟着循环；完全没线索的不归类', () => {
    const spans = stageSpans([{ id: 'loop' }, { id: 'loop/a', stage: 'bug', parent: 'loop' }, { id: 'loop/note', parent: 'loop' }, { id: 'alone' }, { id: 'typo', stage: 'nope' }], [{ from: 'loop/a', to: 'alone', kind: 'route' }], stages)
    expect(spans.get('loop/note')).toEqual([2, 2])
    expect([spans.has('alone'), spans.has('typo')]).toEqual([false, false])
  })
})
