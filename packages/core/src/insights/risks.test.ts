import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject } from '../store/project.js'
import type { RunState, EventEnvelope, EventPayloads, EventType } from '../types.js'
import { computeRisks, computeRiskSnapshot, type RiskSnapshot } from './risks.js'
const now = new Date('2026-11-06T12:00:00Z')
const run: RunState = { runId: 'run-1', workflowId: 'flow', workflowVersion: '1', requirementId: 'REQ-001', status: 'running', startedAt: '2026-11-06T11:00:00Z', nodes: {}, args: {}, expansions: [], budget: { tokens: 100 } }
const event = <T extends EventType>(type: T, data: EventPayloads[T], nodeId = 'test'): EventEnvelope<T> => ({ type, data, nodeId, runId: 'run-1', seq: 1, ts: '2026-11-06T11:59:00Z', actor: { type: 'system', id: 'test' }, hash: '', prevHash: '' })
const base = (): RiskSnapshot => ({ requirements: [], runs: [], attention: [] })
describe('确定性风险规则', () => {
  it('质量日志断链返回高风险，证据直达质量日志，锚点落后不报断链', () => {
    const snapshot = base()
    snapshot.quality = { ok: false, brokenAt: 7, anchorBehind: false } as never
    expect(computeRiskSnapshot(snapshot, 'shop', now)[0]).toMatchObject({ key: 'gate-failed:shop//quality-broken', level: 'high', detail: expect.stringContaining('第 7 条'), evidence: [{ href: '/s/shop/settings?tab=quality' }] })
    snapshot.quality = { ok: false, anchorBehind: true } as never
    expect(computeRiskSnapshot(snapshot, 'shop', now)).toEqual([])
  })
  it('真实质量日志损坏不使风险接口报错，跳过不可信的缺陷和成绩单读模型', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-risk-broken-'))
    try {
      const stores = await initProject(root)
      await stores.workspaces.createRequirement({ title: '断链风险' })
      await mkdir(join(stores.meshonalDir, 'quality'), { recursive: true })
      await writeFile(join(stores.meshonalDir, 'quality/log.jsonl'), 'broken\n')
      expect(await computeRisks(stores, 'shop', now)).toMatchObject([{ key: 'gate-failed:shop//quality-broken', level: 'high' }])
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  it.each([[4, undefined], [4.1, 'medium'], [24, 'medium'], [24.1, 'high']] as const)('待办 %s 小时', (hours, level) => {
    const snapshot = base(); snapshot.attention.push({ requestId: 'a', runId: 'run-1', nodeId: 'human', requirementId: 'REQ-001', ask: '确认', form: 'approve', createdAt: new Date(now.getTime() - hours * 3600000).toISOString() })
    expect(computeRiskSnapshot(snapshot, 'shop', now)[0]?.level).toBe(level)
  })
  it.each([[79, undefined], [80, 'medium'], [100, 'high']] as const)('预算 %s%%', (tokens, level) => {
    const snapshot = base(); snapshot.runs.push({ run, events: [event('harness.usage', { inputTokens: tokens, outputTokens: 0 })] })
    expect(computeRiskSnapshot(snapshot, 'shop', now).find((risk) => risk.kind === 'budget')?.level).toBe(level)
  })
  it('15 分钟阈值、暂停不算停滞、返回不带 state', () => {
    const snapshot = base(); snapshot.runs.push({ run: { ...run, startedAt: '2026-11-06T11:45:00Z' }, events: [] })
    expect(computeRiskSnapshot(snapshot, 'shop', now)).toHaveLength(0)
    snapshot.runs[0]!.run.startedAt = '2026-11-06T11:44:59Z'
    const risk = computeRiskSnapshot(snapshot, 'shop', now)[0]!
    expect(risk).toMatchObject({ kind: 'stalled', level: 'high', evidence: [{ href: '/s/shop/run/run-1', label: expect.any(String) }] }); expect(risk).not.toHaveProperty('state')
    snapshot.runs[0]!.run.status = 'waiting_human'; expect(computeRiskSnapshot(snapshot, 'shop', now)).toHaveLength(0)
  })
  it('失败指纹、评审早停、校验失败、截止、缺陷和退化', () => {
    const snapshot = base()
    snapshot.runs.push({ run, events: [event('retry.suppressed', { fingerprint: 'f', code: 'error', count: 2, reason: '重复' }), event('review.exhausted', { rounds: 2, action: 'human', reason: 'no_progress' }), event('gate.result', { pass: false, checks: [] })] })
    snapshot.requirements.push({ id: 'REQ-001', title: '截止', status: 'active', links: [], createdAt: '2026-11-06T00:00:00Z', updatedAt: '2026-11-06T00:00:00Z', dueAt: '2026-11-06T13:00:00Z' })
    snapshot.defects = [{ id: 'D-1', title: '缺陷', requirementId: 'REQ-001' }]
    snapshot.scorecards = [{ key: { by: 'node', nodeId: 'test' }, label: '测试', regression: { suspected: true } } as never]
    const risks = computeRiskSnapshot(snapshot, 'shop', now)
    expect(risks.map((r) => r.kind).sort()).toEqual(['repeat-failure', 'review-stuck', 'gate-failed', 'deadline', 'defect-escape', 'regression'].sort())
    expect(risks.every((r) => r.key.startsWith(`${r.kind}:shop/`))).toBe(true)
  })
  it('成绩单退化的证据直接指向评测页那张成绩单，探索性的不报', () => {
    const snapshot = base()
    snapshot.scorecards = [
      { key: { by: 'node', workflowId: 'meshonal-standard', nodeId: 'prd' }, label: 'meshonal-standard/prd', regression: { suspected: true, reason: '最近配方一次通过率 100% → 25%' } } as never,
      { key: { by: 'node', workflowId: 'meshonal-standard', nodeId: 'design' }, label: 'meshonal-standard/design', regression: { suspected: false, exploratory: true, reason: '样本不足' } } as never,
    ]
    const risks = computeRiskSnapshot(snapshot, 'shop', now)
    expect(risks).toHaveLength(1)
    expect(risks[0]).toMatchObject({ kind: 'regression', detail: 'meshonal-standard/prd：最近配方一次通过率 100% → 25%',
      evidence: [{ href: '/s/shop/eval?card=meshonal-standard%2Fprd' }], actions: [{ href: '/s/shop/eval?card=meshonal-standard%2Fprd' }] })
  })
  it('几十万条事件的长运行不爆栈', () => {
    const snapshot = base()
    const many = Array.from({ length: 300_000 }, () => event('harness.message', { role: 'system', text: '' }))
    snapshot.runs.push({ run: { ...run, status: 'waiting_human' }, events: many })
    expect(() => computeRiskSnapshot(snapshot, 'shop', now)).not.toThrow()
  })
  it('进程已经退出的运行报"中断"，不叫人去检查"运行中的节点"，也不再算预算', () => {
    const snapshot = base(); snapshot.runs.push({ run, interrupted: true, events: [event('harness.usage', { inputTokens: 100, outputTokens: 0 })] })
    expect(computeRiskSnapshot(snapshot, 'shop', now)).toMatchObject([{ kind: 'stalled', level: 'medium', title: '运行中断了' }])
  })
  it('后来重跑过同一条流程，或主运行开始得更晚，旧运行的问题不再报；还在跑的照报', () => {
    const later = (over: Partial<RunState>): RunState => ({ ...run, runId: 'run-2', status: 'succeeded', startedAt: '2026-11-06T11:30:00Z', ...over })
    const stuck = event('review.exhausted', { rounds: 2, action: 'human', reason: 'no_progress' })
    const kinds = (old: Partial<RunState>, next: RunState, primaryRunId?: string) => {
      const snapshot = base()
      snapshot.requirements.push({ id: 'REQ-001', title: '需求', status: 'active', links: [], createdAt: run.startedAt, updatedAt: run.startedAt, primaryRunId })
      snapshot.runs.push({ run: { ...run, ...old }, events: [stuck], lastAt: '2026-11-06T11:59:00Z' }, { run: next, events: [] })
      return computeRiskSnapshot(snapshot, 'shop', now).map((risk) => risk.kind)
    }
    expect(kinds({ status: 'failed' }, later({}))).toEqual([])
    expect(kinds({ status: 'failed' }, later({ workflowId: 'other' }))).toEqual(['review-stuck'])
    expect(kinds({ status: 'failed' }, later({ workflowId: 'other' }), 'run-2')).toEqual([])
    expect(kinds({ status: 'running' }, later({}))).toEqual(['review-stuck'])
  })
  it('完成的节点不继续报历史失败，已交付需求不报截止', () => {
    const snapshot = base(); snapshot.runs.push({ run: { ...run, status: 'succeeded' }, events: [event('gate.result', { pass: false, checks: [] })] })
    snapshot.requirements.push({ id: 'REQ-001', title: '完成', status: 'delivered', links: [], createdAt: '2026-01-01', updatedAt: '2026-01-01', dueAt: '2026-01-02' })
    expect(computeRiskSnapshot(snapshot, 'shop', now)).toEqual([])
  })
})
