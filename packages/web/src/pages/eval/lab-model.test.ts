import { describe, expect, it } from 'vitest'
import type { LabOrigin, LabReport, LabTrial, ReplayStep } from '@meshonal/core'
import { addNode, connectFlow, deleteNode, flowProblem, startingFlow } from './lab-graph'
import { contrasts, extraIndices, firstDifference, firstSignal, labLink, pairStats, readOrigin } from './lab-model'

describe('回放导航和步骤差异', () => {
  it('节点工具步骤、个人与空间消息可直接定位，URL 只有标识', () => {
    const origins: Exclude<LabOrigin, { kind: 'prompt' }>[] = [
      { kind: 'node', runId: 'run-1', nodeId: 'plan/a' },
      { kind: 'trial', reportId: 'report-1', variant: 'B+', repeat: 2 },
      { kind: 'message', scope: 'personal', threadId: 'thread', messageId: 'reply' },
      { kind: 'message', scope: 'space', threadId: 'thread', messageId: 'reply' },
    ]
    for (const origin of origins) {
      const q = new URL(labLink(origin, 'invoke', 32), 'http://localhost').searchParams
      expect(readOrigin(q)).toEqual(origin)
      expect(q.get('toolSeq')).toBe(origin.kind === 'node' ? '32' : null)
      expect(q.get('tab')).toBe('lab')
    }
    expect(readOrigin(new URLSearchParams('scope=x&threadId=t&messageId=m'))).toBeUndefined()
  })
  it('消息按出现次数相抵，正常压缩不计故障', () => {
    expect([...extraIndices(['a', 'a', 'b', 'c'], ['b', 'a'])]).toEqual([1, 3])
    const steps = [{ signals: [{ label: '上下文压缩' }] }, { error: '异常' }, { error: '更晚' }] as ReplayStep[]
    expect(firstSignal(steps)).toBe(steps[1])
  })
})

describe('评分画布', () => {
  it('按字段聚集评分节点，后添加的规则仍与上游对齐', () => {
    const first = addNode(startingFlow(), 'tokens', 'limit')
    const second = addNode(first, 'extract', 'field')
    const field = second.nodes.find(n => n.id === 'field')!
    const third = addNode(second, 'includes', 'one', field)
    const last = addNode(third, 'excludes', 'two', field)
    const y = (id: string) => last.nodes.find(n => n.id === id)!.y
    expect(y('field')).toBe((y('one') + y('two')) / 2)
    expect(y('two')).toBeLessThan(y('agent'))
    expect(y('agent')).toBeLessThan(y('limit'))
  })
  it('直接对比和并行评分之间切换，提取节点可改写规则的输入，保留撤销前的连线', () => {
    const start = startingFlow()
    const one = addNode(start, 'includes', 'has')
    const rule = one.nodes.find(n => n.id === 'has')!
    rule.value = 'sql'
    const two = addNode(one, 'extract', 'field', rule)
    expect(one.edges).toContainEqual({ source: 'agent', target: 'has' })
    expect(two.edges).toContainEqual({ source: 'field', target: 'has' })
    expect(flowProblem(two)).toContain('提取')
    two.nodes.find(n => n.id === 'field')!.value = 'query'
    const parallel = addNode(two, 'tokens', 'budget')
    expect(flowProblem(parallel)).toBe('')
    expect(connectFlow(parallel, 'field', 'budget')).toBeUndefined()
    expect(connectFlow(parallel, 'end', 'agent')).toBeUndefined()
    expect(connectFlow(parallel, 'agent', 'has')?.edges).not.toContainEqual({ source: 'field', target: 'has' })
    const cleaned = ['field', 'has', 'budget'].reduce(deleteNode, parallel)
    expect(cleaned.edges).toEqual(start.edges)
  })
})

describe('结果对照', () => {
  const trial = (variant: string, repeat: number, score?: number): LabTrial => ({
    variant, repeat, execution: 'messages', status: 'completed', spans: [], startedAt: '',
    verdict: { score, outcome: score === undefined ? 'insufficient' : score === 100 ? 'pass' : 'fail', checks: [], scope: 'output' },
  } as LabTrial)
  it('只比较配对的同轮结果，用失败和无证据样本验证分母', () => {
    const report = { variants: ['A', 'A+', 'B', 'B+'].map(id => ({ id })), trials: [
      trial('A', 1, 50), trial('A+', 1, 100), trial('A', 2, 100), trial('A+', 2, 90),
      trial('A', 3, 100), trial('A+', 3), trial('B', 4, 100),
    ] } as LabReport
    expect(contrasts(report)).toHaveLength(4)
    expect(pairStats(report, 'A', 'A+')).toEqual({ total: 2, delta: 20, wins: 1, losses: 1 })
    expect(pairStats(report, 'A', 'B').delta).toBeUndefined()
  })
  it('选择相同原始轮次的首次分歧，工具与文字分开标记', () => {
    const a = trial('A', 1), b = trial('B', 1)
    const span = (round: number, text: string, actions: string) => ({
      id: String(round), kind: 'llm' as const, name: '', status: 'ok' as const, startedAt: '',
      attributes: { round, text, actions, stepId: 'turn.' + round },
    })
    a.spans = [span(1, 'a', 'b'), span(2, 'z', 's')]
    b.spans = [span(1, 'a', 'b'), span(2, 'y', 's')]
    expect(firstDifference(a, b)).toEqual({ round: 2, stepId: 'turn.2', label: '回复内容不同' })
    b.spans[0] = span(1, 'a', 'c')
    expect(firstDifference(a, b)?.label).toContain('工具')
  })
})

