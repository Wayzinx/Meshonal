import { describe, expect, it } from 'vitest'
import type { Proposal, RequirementOutcome, Risk } from '../api.js'
import type { AttentionItem } from '../interfaces.js'
import { attentionAssignees, needsOf, type NeedRequirement } from './needs.js'

const at = (minutes: number) => new Date(Date.parse('2026-12-20T08:00:00Z') + minutes * 60_000).toISOString()
const outcome = (value: Partial<RequirementOutcome>): RequirementOutcome => ({ flow: 'running', acceptance: { status: 'pending', met: 0, total: 5 }, ...value })
const requirement = (id: string, value: Partial<RequirementOutcome> = {}, extra: Partial<NeedRequirement> = {}): NeedRequirement =>
  ({ id, title: `需求 ${id}`, status: 'active', updatedAt: at(0), primaryRunId: `run-${id}`, outcome: outcome(value), ...extra })
const stuck = (id: string) => ({ flow: 'blocked' as const, stuck: { runId: `run-${id}`, nodeId: 'dev', title: '编码', reason: '编译不过' } })
const ask = (requestId: string, requirementId: string, extra: Partial<AttentionItem> = {}): AttentionItem =>
  ({ requestId, requirementId, runId: `run-${requirementId}`, nodeId: 'approve', ask: '是否准出？', form: 'approve', createdAt: at(1), ...extra })
const risk = (kind: Risk['kind'], extra: Partial<Risk> = {}): Risk =>
  ({ key: `${kind}:shop/x`, kind, level: 'medium', spaceId: 'shop', title: kind, detail: '说明', evidence: [{ label: '依据', href: '/s/shop/run/run-9' }], firstSeenAt: at(2), lastSeenAt: at(2), actions: [], state: 'open', ...extra })
const proposal = (id: string, status: Proposal['status'] = 'pending'): Proposal =>
  ({ id, threadId: 't-1', title: '统一角色配置', summary: '改 15 个角色', risk: 'medium', steps: [], hash: 'h', status, createdAt: at(3), createdBy: { type: 'agent', role: 'steward', harness: 'codex' } })
const goal = (enabled: boolean, phase: string) => ({ goal: { drive: { enabled, phase } } }) as unknown as Partial<NeedRequirement>
const kinds = (items: ReturnType<typeof needsOf>) => items.map((item) => item.kind)

describe('需要我处理', () => {
  it('五类事情合成一份清单，按"越挡路越靠前"排', () => {
    const items = needsOf({
      requirements: [requirement('A'), requirement('B', stuck('B')), requirement('C', { flow: 'finished', release: { verdict: 'blocked', label: '不准出', blockers: ['a', 'b'], source: 'artifact', at: at(4) } })],
      attention: [ask('q1', 'A')], proposals: [proposal('p1'), proposal('p2', 'applied')], risks: [risk('regression', { evidence: [{ label: '成绩单', href: '/s/shop/eval?card=x' }] })],
    })
    expect(kinds(items)).toEqual(['attention', 'failure', 'proposal', 'acceptance', 'risk'])
    expect(items.map((item) => item.href)).toEqual(['/attention?requestId=q1', '/run/run-B?node=dev', '/?thread=t-1', '/req/C?tab=acceptance', '/eval?card=x'])
    expect(items[1]).toMatchObject({ title: '需求 B', detail: '卡在「编码」：编译不过', action: '看原因' })
    expect(items[3]).toMatchObject({ level: 'high', detail: '流程已跑完 · 0/5 条验收标准有证据 · 准出结论：不准出（2 项阻塞）' })
  })

  it('同一处卡点只出现一次：有待办就不再列失败，已在清单里的运行不再单列解释它的风险', () => {
    const items = needsOf({
      requirements: [requirement('A', stuck('A')), requirement('B', stuck('B'))], attention: [ask('q1', 'A')],
      risks: [risk('waiting-human', { requirementId: 'A' }), risk('repeat-failure', { requirementId: 'A', runId: 'run-A' }), risk('gate-failed', { requirementId: 'B', runId: 'run-B' }), risk('stalled', { requirementId: 'B', runId: 'run-other' }), risk('budget', { requirementId: 'B', runId: 'run-B' })],
    })
    expect(items.map((item) => [item.kind, item.title])).toEqual([['attention', '是否准出？'], ['failure', '需求 B'], ['risk', 'budget'], ['risk', 'stalled']])
  })

  it('Lead 正在处理的失败先不叫人；它停下、报错或没开持续推进就叫', () => {
    const list = (extra: Partial<NeedRequirement>) => kinds(needsOf({ requirements: [requirement('A', stuck('A'), extra)], attention: [] }))
    expect([goal(true, 'working'), goal(true, 'waiting'), goal(true, 'error'), goal(true, 'blocked'), goal(false, 'idle'), {}].map(list)).toEqual([[], [], ['failure'], ['failure'], ['failure'], ['failure']])
  })

  it('开着持续推进、Lead 却停下了：没有人会再往下做，要让人知道；等验收的只说验收', () => {
    const list = (enabled: boolean, phase: string, value: Partial<RequirementOutcome> = {}) => needsOf({ requirements: [requirement('A', value, goal(enabled, phase))], attention: [] }).map((item) => [item.kind, item.level, item.href])
    expect(list(true, 'idle')).toEqual([['failure', 'medium', '/req/A?tab=chat']])
    expect(list(true, 'blocked')).toEqual([['failure', 'high', '/req/A?tab=chat']])
    expect([list(true, 'working'), list(true, 'waiting'), list(false, 'idle'), list(false, 'paused')]).toEqual([[], [], [], []])
    expect(list(true, 'idle', { flow: 'finished' })).toEqual([['acceptance', 'medium', '/req/A?tab=acceptance']])
  })

  it('人主动取消的、已归档、已交付、稍后提醒和已回答的都不叫人', () => {
    expect(needsOf({
      requirements: [requirement('A', { flow: 'blocked' }), requirement('B', stuck('B'), { status: 'archived' }), requirement('C', { flow: 'finished' }, { status: 'delivered' }), requirement('D', { flow: 'none' })],
      attention: [ask('q1', 'B'), ask('q2', 'D', { answeredAt: at(5) })], risks: [risk('budget', { state: 'snoozed' }), risk('budget', { requirementId: 'B' })],
    })).toEqual([])
  })

  it('Lead 处理失败一天内提醒；主流程已经卡住时只说主流程', () => {
    const failed = { recentRuns: [{ runId: 'run-lead', status: 'failed' as const, startedAt: at(0), kind: 'task' as const }] }
    const list = (extra: Partial<NeedRequirement>, now: string, value: Partial<RequirementOutcome> = {}) => needsOf({ requirements: [requirement('A', value, extra)], attention: [], now: new Date(now) }).map((item) => [item.runId, item.href])
    expect(list(failed, at(60))).toEqual([['run-lead', '/req/A?tab=chat']])
    expect(list(failed, at(60 * 25))).toEqual([])
    expect(list(failed, at(60), stuck('A'))).toEqual([['run-A', '/run/run-A?node=dev']])
    expect(list({ recentRuns: [{ ...failed.recentRuns[0]!, kind: undefined }] }, at(60))).toEqual([])
    expect(list({ ...failed, ...goal(true, 'working') }, at(60))).toEqual([])
    // 流程已经跑完：等验收和刚失败的处理是两件事，都要列
    expect(list(failed, at(60), { flow: 'finished' })).toEqual([['run-lead', '/req/A?tab=chat'], ['run-A', '/req/A?tab=acceptance']])
  })

  it('同类里先高后中，再按等得最久的在前', () => {
    const items = needsOf({ requirements: [requirement('A')], attention: [ask('new', 'A', { createdAt: at(9) }), ask('old', 'A', { createdAt: at(1) })], risks: [risk('budget', { key: 'm' }), risk('deadline', { key: 'h', level: 'high', firstSeenAt: at(9) })] })
    expect(items.map((item) => item.ref)).toEqual(['old', 'new', 'h', 'm'])
  })
})

it('待办派给谁：指定人 > 承担这项职责的成员 > 需求负责人', () => {
  const members = [{ id: 'ann', name: '安', role: 'member' as const, duties: ['qa'] }, { id: 'bob', name: '博', role: 'member' as const }]
  expect(attentionAssignees({ assignees: ['bob'], owner: 'qa' }, members, 'zed')).toEqual({ ids: ['bob'], fallback: false })
  expect(attentionAssignees({ owner: 'qa' }, members, 'zed')).toEqual({ ids: ['ann'], fallback: false })
  expect(attentionAssignees({ owner: 'pm' }, members, 'zed')).toEqual({ ids: ['zed'], fallback: true })
  expect(attentionAssignees({ owner: 'pm' }, members)).toEqual({ ids: [], fallback: false })
})

it('需求没写负责人、或事情不挂在需求上时，归空间负责人', () => {
  const members = [{ id: 'boss', name: '负责人', role: 'owner' as const }, { id: 'ann', name: '安', role: 'member' as const }]
  const items = needsOf({ requirements: [requirement('A', stuck('A')), requirement('B', { flow: 'finished' }, { owner: 'ann' })], attention: [], proposals: [proposal('p1')], risks: [risk('budget')], members })
  expect(items.map((item) => [item.kind, item.assignees])).toEqual([['failure', ['boss']], ['proposal', ['boss']], ['acceptance', ['ann']], ['risk', ['boss']]])
})
