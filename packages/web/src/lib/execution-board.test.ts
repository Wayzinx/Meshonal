import { describe, expect, it } from 'vitest'
import type { ProjectOverview, RunAgentSessionSummary, RunDetail, RunSummary, StewardThread } from '@meshonal/core'
import {
  autoColumnForNode,
  buildRunBoardCards,
  buildSpaceBoardCards,
  collectBoardFacets,
  filterBoardCards,
  harnessDisplayName,
  normalizeHarnessKey,
  resolveCardColumn,
} from './execution-board'

describe('Agent 执行看板模型（execution-board）', () => {
  it('按 Agent 实时状态自动流转到对应列', () => {
    expect(autoColumnForNode('waiting_human')).toBe('attention')
    expect(autoColumnForNode('failed')).toBe('attention')
    expect(autoColumnForNode('running')).toBe('running')
    expect(autoColumnForNode('succeeded', { activeFollowup: true })).toBe('running')
    expect(autoColumnForNode('succeeded', { waitingUntil: Date.now() + 10_000 })).toBe('attention')
    expect(autoColumnForNode('succeeded')).toBe('review')
    expect(autoColumnForNode('pending')).toBe('todo')
    expect(autoColumnForNode('skipped')).toBe('idle')
  })

  it('归一化主流 Agent Harness 名称与图标键', () => {
    expect(normalizeHarnessKey('claude-acp')).toBe('claude-code')
    expect(harnessDisplayName('claude-acp')).toBe('Claude Code')
    expect(normalizeHarnessKey('codex-acp')).toBe('codex')
    expect(harnessDisplayName('codex')).toBe('Codex')
    expect(normalizeHarnessKey('antigravity')).toBe('antigravity')
    expect(harnessDisplayName('antigravity')).toBe('Antigravity')
  })

  it('构建单次运行看板并支持按机器 / Agent / 关键词过滤与手动列覆盖', () => {
    const detail = {
      run: {
        runId: 'run-1',
        requirementId: 'REQ-100',
        status: 'running',
        nodes: {
          n1: { nodeId: 'n1', status: 'running', attempts: 1 },
          n2: { nodeId: 'n2', status: 'failed', attempts: 1 },
          n3: { nodeId: 'n3', status: 'succeeded', attempts: 1 },
        },
      },
      workflow: { id: 'wf-1', title: '测试闭环', version: '1', stages: [{ id: 's1', title: '执行' }] },
      graph: {
        nodes: [
          { id: 'n1', kind: 'agent', title: '执行冒烟', stage: 's1', status: 'running', harness: 'codex', attempts: 1, activity: { state: 'tool', tool: 'Bash', input: '{"command":"npm test"}', since: '' } },
          { id: 'n2', kind: 'agent', title: '准出硬门', stage: 's1', status: 'failed', harness: 'claude-code', attempts: 1, error: '覆盖缺口' },
          { id: 'n3', kind: 'agent', title: '用例评审', stage: 's1', status: 'succeeded', harness: 'antigravity', attempts: 1 },
        ],
        edges: [],
      },
    } as unknown as RunDetail

    const sessions: RunAgentSessionSummary[] = [
      { nodeId: 'n1', title: '执行冒烟', kind: 'agent', status: 'running', harness: 'codex', deviceId: 'mac-pro', liveTurn: true, activeFollowup: false, messageCount: 4, followupCount: 0 },
      { nodeId: 'n2', title: '准出硬门', kind: 'agent', status: 'failed', harness: 'claude-code', liveTurn: false, activeFollowup: false, messageCount: 2, followupCount: 0 },
      { nodeId: 'n3', title: '用例评审', kind: 'agent', status: 'succeeded', harness: 'antigravity', sessionId: 's-3', liveTurn: false, activeFollowup: false, messageCount: 8, followupCount: 0 },
    ]

    const cards = buildRunBoardCards({
      runId: 'run-1',
      detail,
      sessions,
      requirementTitle: 'DataLeap 全流程自测',
      deviceNames: { 'mac-pro': 'H29MY4CX76' },
    })

    expect(cards.find((c) => c.nodeId === 'n1')).toMatchObject({
      autoColumn: 'running',
      spinning: true,
      machineLabel: 'H29MY4CX76',
      harnessLabel: 'Codex',
      subtitle: '正在运行 npm test',
    })
    expect(cards.find((c) => c.nodeId === 'n2')?.autoColumn).toBe('attention')
    expect(cards.find((c) => c.nodeId === 'n3')?.autoColumn).toBe('review')

    const facets = collectBoardFacets(cards)
    expect(facets.machines.map((m) => m.label)).toContain('H29MY4CX76')
    expect(facets.harnesses.map((h) => h.key).sort()).toEqual(['antigravity', 'claude-code', 'codex'])

    const onlyCodex = filterBoardCards(cards, { query: '', machine: 'all', harness: 'codex', showArchived: false }, new Set())
    expect(onlyCodex).toHaveLength(1)
    expect(onlyCodex[0]!.nodeId).toBe('n1')

    expect(resolveCardColumn(cards[0]!, 'manual', { [cards[0]!.id]: 'review' })).toBe('review')
    expect(resolveCardColumn(cards[0]!, 'auto', { [cards[0]!.id]: 'review' })).toBe('running')
  })

  it('构建空间全局看板：聚合运行节点、需求与设备会话', () => {
    const project = {
      name: 'DataLeap',
      requirements: [
        { id: 'REQ-1', title: '登录改造', status: 'active', stages: [], pendingAttention: 1, usage: { inputTokens: 0, outputTokens: 0 }, updatedAt: '2026-12-09T10:00:00Z' },
        { id: 'REQ-2', title: '空需求', status: 'draft', stages: [], pendingAttention: 0, usage: { inputTokens: 0, outputTokens: 0 }, updatedAt: '2026-12-09T09:00:00Z' },
      ],
      attention: [],
      totals: { requirements: 2, active: 1, waiting: 1, delivered: 0 },
    } as unknown as ProjectOverview

    const runs: RunSummary[] = [
      { runId: 'run-1', workflowId: 'wf', workflowTitle: '主流程', requirementId: 'REQ-1', status: 'running', startedAt: '2026-12-09T10:00:00Z', progress: { done: 1, total: 2, failed: 0 }, usage: { inputTokens: 0, outputTokens: 0 } },
    ]
    const threads: StewardThread[] = [
      { id: 'th-1', title: '排查权限', status: 'replying', updatedAt: '2026-12-09T10:05:00Z', runtime: { harness: 'claude-code', device: 'dev-1', dir: '/Users/demo/app' } } as StewardThread,
    ]
    const cards = buildSpaceBoardCards({
      project,
      runs,
      runSessionsByRunId: {
        'run-1': [
          { nodeId: 'dev', title: '编码实现', kind: 'agent', status: 'running', harness: 'codex', liveTurn: true, activeFollowup: false, messageCount: 3, followupCount: 0 },
        ],
      },
      threads,
      devices: [{ id: 'dev-1', displayName: 'MacBook Pro' }],
    })

    expect(cards.some((c) => c.kind === 'node' && c.autoColumn === 'running' && c.requirementId === 'REQ-1')).toBe(true)
    expect(cards.some((c) => c.kind === 'requirement' && c.requirementId === 'REQ-2' && c.autoColumn === 'todo')).toBe(true)
    expect(cards.some((c) => c.kind === 'thread' && c.machineLabel === 'MacBook Pro' && c.autoColumn === 'running')).toBe(true)
  })
})
