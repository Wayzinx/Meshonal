import { describe, expect, it } from 'vitest'
import type { NeedItem, RunAgentSessionSummary, RunSummary, StewardThread } from '@meshonal/core'
import { boardCards } from './requirements-board-model'

const at = '2026-12-09T10:00:00Z'
const need = (kind: NeedItem['kind'], patch: Partial<NeedItem> = {}): NeedItem => ({ key: kind, kind, level: 'medium', title: kind, action: '看', href: `/${kind}`, at, assignees: [], ...patch })
const run = (runId: string, patch: Partial<RunSummary> = {}): RunSummary => ({ runId, workflowId: 'wf', workflowTitle: '主流程', requirementId: 'REQ-1', status: 'running', startedAt: at, progress: { done: 0, total: 3, failed: 0 }, usage: { inputTokens: 0, outputTokens: 0 }, ...patch })
const session = (nodeId: string, status: RunAgentSessionSummary['status'], patch: Partial<RunAgentSessionSummary> = {}): RunAgentSessionSummary => ({ nodeId, title: nodeId, kind: 'agent', status, liveTurn: false, activeFollowup: false, messageCount: 0, followupCount: 0, ...patch })
const requirements = [{ id: 'REQ-1', title: '登录改造' }]

describe('需求看板', () => {
  it('等人处理和待验收直接来自待办清单', () => {
    const cards = boardCards({ needs: [need('attention'), need('acceptance'), need('risk', { level: 'high' })], requirements, runs: [], sessions: {} })
    expect(cards.map((c) => [c.id, c.column, c.tone])).toEqual([['attention', 'needs', 'waiting'], ['acceptance', 'review', 'waiting'], ['risk', 'needs', 'failed']])
  })

  it('进行中写清谁在哪台机器上做什么；后面的步骤合成一张卡，先点名已就绪的', () => {
    const cards = boardCards({
      needs: [], requirements, runs: [run('r1')], devices: { mac: 'MacBook Pro' },
      sessions: { r1: [session('dev', 'running', { harness: 'codex-acp', role: 'rd', deviceId: 'mac' }), session('done', 'succeeded'), session('review', 'pending'), session('test', 'ready')] },
    })
    expect(cards).toHaveLength(2)
    expect(cards[0]).toMatchObject({ column: 'running', title: 'dev', detail: '主流程', harnessLabel: 'Codex', role: 'rd', machine: 'MacBook Pro', requirementTitle: '登录改造', href: '/run/r1?view=sessions&node=dev' })
    expect(cards[1]).toMatchObject({ column: 'queued', title: '后面还有 2 步', detail: 'test、review', label: '1 步可以开始', href: '/run/r1' })
  })

  it('在等名额、等恢复的放进排队，写清在等什么，不算在执行', () => {
    const waiting = { kind: 'slot' as const, reason: '能用的执行器都排满了', since: at }
    const cards = boardCards({ needs: [], requirements, runs: [run('r1')], sessions: { r1: [session('dev', 'running', { harness: 'codex', waiting })] } })
    expect(cards).toEqual([expect.objectContaining({ column: 'queued', label: '等名额', detail: '排队等名额：能用的执行器都排满了', at })])
    expect(cards[0]!.live).toBeUndefined()
  })

  it('跑完的、中断的运行和没在回复的对话不上看板', () => {
    const sessions = { done: [session('a', 'succeeded')], dead: [session('b', 'running')] }
    const thread = (id: string, patch: Partial<StewardThread>) => ({ id, title: id, updatedAt: at, status: 'idle', ...patch }) as StewardThread
    const cards = boardCards({
      needs: [], requirements, sessions, runs: [run('done', { status: 'succeeded' }), run('dead', { interrupted: true })],
      threads: [thread('idle', {}), thread('live', { status: 'replying' }), thread('old', { status: 'replying', archivedAt: at })],
    })
    expect(cards.map((c) => c.id)).toEqual(['thread:live'])
  })
})
