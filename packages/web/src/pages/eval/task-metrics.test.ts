import { describe, expect, it } from 'vitest'
import type { ReplayStep, RunDetail, RunExecutionTrace, RunSummary } from '@meshonal/core'
import { addNode, flowProblem, startingFlow } from './lab-graph'
import { locateStep } from './lab-model'
import { applyQuickRule, difference, inspectRun, matchesRule, newestFirst, quickRule, sameTask, type Goals, type MetricId, type Reading } from './task-metrics'
import { editableArgs, rerunCommand } from './task-rerun'

const requirementId = 'req-1'
const startedAt = '2026-12-01T11:00:00Z'
const endedAt = '2026-12-01T11:02:00Z'
const goals: Goals = { output: { nodeId: 'sql', value: 'DISTINCT', kind: 'includes' } }
const fixture = () => ({
  run: { runId: 'base', requirementId, workflowId: 'query', startedAt, endedAt, status: 'succeeded',
    nodes: { sql: { checks: [{ pass: true, criterion: 'is SQL' }, { pass: false, criterion: 'unique users' }] } },
    budget: { tokens: 800, minutes: 1 }, args: { n: 1, __private: 'hidden', workflowRev: 3, tier: 'high' } },
  graph: { nodes: [{ id: 'sql', title: '生成 SQL', status: 'succeeded' }, { id: 'skip', status: 'skipped' }] },
  usage: { inputTokens: 300, outputTokens: 200, costUsd: 0.02, unpricedTokens: 120 },
}) as unknown as RunDetail
const trace = () => ({
  toolCallCount: 2, nodes: [{ nodeId: 'sql', bottlenecks: [], totalMs: 900, tokens: 500,
    attempts: [{ invocations: [{ id: 'first', outcome: 'error', toolSpans: [{ seqStart: 42, tool: 'lookup', output: 'unknown table', ok: false }], messages: [] }] },
      { invocations: [{ id: 'last', outcome: 'ok', toolSpans: [{ seqStart: 52, tool: 'lookup', ok: true }],
        messages: [{ role: 'assistant', kind: 'thought', text: 'DISTINCT' }, { role: 'assistant', kind: 'reply', text: 'SELECT COUNT(*)' }] }] }] }],
}) as unknown as RunExecutionTrace
function row(rows: Reading[], id: MetricId) { return rows.find(r => r.id === id)! }

describe('任务评测', () => {
  it('跳过的节点不计入分母，执行成功与自检、业务质量分开核对', () => {
    const { rows } = inspectRun(fixture(), trace(), goals)
    expect(row(rows, 'nodes')).toMatchObject({ state: 'pass', value: 1, actual: '1 / 1 · 100%' })
    expect(row(rows, 'completion')).toMatchObject({ state: 'fail', value: 0.5, focus: { evidence: 'unique users' } })
    expect(row(rows, 'output')).toMatchObject({ state: 'fail', focus: { invocation: 'last', answer: true, evidence: 'SELECT COUNT(*)' } })
    expect(row(rows, 'tools')).toMatchObject({ state: 'fail', value: 1, focus: { toolSeq: 42, invocation: 'first', evidence: 'lookup 调用失败 · unknown table' } })
  })
  it('未记录、部分计价、部分工具回执不会得到虚假的通过或改善', () => {
    const d = fixture()
    const before = inspectRun(d, undefined, goals).rows
    for (const id of ['tools', 'output'] as const) expect(row(before, id)).toMatchObject({ state: 'unknown', value: undefined })
    const t = trace()
    t.toolCallCount = 3
    const after = inspectRun(d, t, { dollars: 1, errors: 2 }).rows
    for (const id of ['tools', 'cost'] as const) {
      expect(row(after, id)).toMatchObject({ state: 'unknown', partial: true })
      expect(difference(row(before, id), row(after, id))).toBeUndefined()
    }
    expect(row(after, 'output').actual).toBe('未评估')
    expect(row(inspectRun(d, t, { dollars: 0.01 }).rows, 'cost').state).toBe('fail')
  })
  it('自定上限覆盖预算，优化方向按质量或消耗判断', () => {
    const d = fixture()
    const { rows } = inspectRun(d, trace(), {})
    expect(row(rows, 'time')).toMatchObject({ state: 'fail', value: 120000 })
    expect(row(rows, 'tokens').state).toBe('pass')
    const after = inspectRun(d, trace(), { seconds: 130, tokens: 490 }).rows
    expect(row(after, 'tokens').state).toBe('fail')
    expect(row(after, 'time').state).toBe('pass')
    const time = row(rows, 'time')
    expect(difference(time, { ...time, value: 100000 })).toEqual({ text: '−20s', trend: 'better' })
    const output = row(rows, 'output')
    expect(difference({ ...output, value: 1 }, { ...output, value: 0 })).toMatchObject({ trend: 'worse' })
    expect(matchesRule({ kind: 'equals', value: 'ok' }, 'OK')).toBe(false)
    expect(matchesRule({ kind: 'excludes', value: 'bad' }, 'ok')).toBe(true)
  })
  it('正在执行与中断任务不会提前比较', () => {
    const d = fixture()
    d.run.status = 'running'
    delete d.run.endedAt
    const pending = inspectRun(d, undefined, {}, Date.parse(startedAt) + 1000)
    expect(pending.working).toBe(true)
    expect(row(pending.rows, 'nodes').state).toBe('pending')
    const stopped = inspectRun({ ...d, interrupted: true }, undefined, {})
    expect(stopped.working).toBe(false)
    expect(row(stopped.rows, 'nodes').state).toBe('unknown')
  })
  it('不同需求、流程、同角色不同标题、进行中的任务不能误配对', () => {
    const a = { runId: 'one', requirementId, workflowId: 'q', startedAt, status: 'succeeded' } as RunSummary
    const other = { ...a, runId: 'two', startedAt: endedAt }
    expect([a, other].sort(newestFirst)[0]).toBe(other)
    expect(sameTask(a, other)).toBe(true)
    for (const patch of [{ runId: 'one' }, { requirementId: 'req-2' }, { workflowId: 'other' }, { status: 'running' as const }]) {
      expect(sameTask(a, { ...other, ...patch })).toBe(false)
    }
    const task = { ...a, kind: 'task', origin: { title: 'first' } } as RunSummary
    expect(sameTask(task, { ...task, runId: 'other', origin: { ...task.origin!, title: 'second' } })).toBe(false)
  })
})

describe('定位、分支和完整重跑', () => {
  it('工具按事件定位，回答按同一调用的最终轮定位，未命中不会选中其他调用', () => {
    const steps = [{ id: 'a', invocationId: 'i', toolSeqs: [4, 5] }, { id: 'b', invocationId: 'i' }, { id: 'c', invocationId: 'j' }] as ReplayStep[]
    expect(locateStep(steps, undefined, 'i', '4', false)?.id).toBe('a')
    expect(locateStep(steps, undefined, 'i', null, true)?.id).toBe('b')
    expect(locateStep(steps, undefined, 'j', '4', false)).toBeUndefined()
    expect(locateStep(steps, 'a', 'i', null, true)?.id).toBe('a')
  })
  it('修改或移除预期均保留工作流其他评分器', () => {
    const base = addNode(startingFlow(), 'tokens', 'limit')
    const a = applyQuickRule(base, goals.output)
    const b = applyQuickRule(a, { kind: 'equals', value: 'OK' })
    expect(quickRule(b)).toEqual({ kind: 'equals', value: 'OK' })
    expect(flowProblem(b)).toBe('')
    expect(b.nodes.length).toBe(a.nodes.length)
    expect(applyQuickRule(b).nodes.map(n => n.id)).toEqual(base.nodes.map(n => n.id))
    expect(flowProblem(applyQuickRule(b))).toBe('')
  })
  it('新运行使用编辑参数与预算，过滤内部参数，拒绝重复启动和不完整的输入', () => {
    const { run } = fixture()
    expect(editableArgs(run)).toEqual({ n: 1 })
    expect(rerunCommand(run, '{"n":2}')).toEqual({ command: 'run.start', body: {
      reason: expect.stringContaining(run.runId), input: { requirementId, workflowId: 'query', budget: run.budget, args: { n: 2 } },
    } })
    for (const input of ['[1]', '{', '{"__private":1}', '{"tier":"a"}', '{"k":"[REDACTED]"}']) {
      expect(() => rerunCommand(run, input)).toThrow()
    }
    expect(() => rerunCommand({ ...run, status: 'running' }, '{}')).toThrow()
    expect(() => rerunCommand({ ...run, kind: 'task', workflowId: 'lead' }, '{}')).toThrow()
  })
  it('派发任务保留执行角色与范围，只替换指令', () => {
    const task = { title: 'test', instructions: 'old', role: 'analyst', writeScope: [] }
    const run = { ...fixture().run, workflowId: 'task:analyst', args: { __leadTask: task } }
    expect(rerunCommand(run, 'new')).toMatchObject({ command: 'task.dispatch', body: { input: {
      requirementId, task: { ...task, instructions: 'new' },
    } } })
    expect(task.instructions).toBe('old')
  })
})
