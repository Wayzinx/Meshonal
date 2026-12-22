import { describe, expect, it } from 'vitest'
import type { SpaceMember, Viewer, WorkflowSummary } from '@meshonal/core'
import type { TeamNode } from '../../api/team'
import { canPostTeam, deviceDraft, discussionPreview, initialDraft, nodeKey, teamDevices, teamPost } from './model'

const workflow: WorkflowSummary = { id: 'delivery', title: '交付', file: 'delivery.workflow.ts', rev: 'r1', editable: false, updatedAt: '', nodes: 5, runs: 0 }
const codex: TeamNode = { id: 'dev', harness: 'codex', online: true }
const claude: TeamNode = { id: 'dev', harness: 'claude-code', online: false }
const draft = { ...initialDraft, text: '  确认进度  ', workflowId: workflow.id, nodeKey: nodeKey(codex) }

describe('团队消息目标和权限', () => {
  it('开发机按设备 ID 去重，同名设备分开，在线 Agent 只计可选组合', () => {
    const result = teamDevices([
      { ...codex, displayName: '开发机' }, claude, codex, { ...codex, harness: 'pi' },
      { ...codex, displayName: '开发机', id: 'second' }, { ...codex, id: 'idle', online: false },
    ])
    expect(result).toEqual({
      online: 2, available: 3,
      list: [
        { id: 'dev', name: '开发机', online: ['codex', 'pi'], offline: ['claude-code'] },
        { id: 'second', name: '开发机', online: ['codex'], offline: [] },
        { id: 'idle', name: 'idle', online: [], offline: ['codex'] },
      ],
    })
    expect(teamDevices([])).toEqual({ online: 0, available: 0, list: [] })
  })

  it('讨论预览与服务端同样按存储顺序取最近 8 条，每条最多 800 个字符', () => {
    const history = Array.from({ length: 10 }, (_, i) => ({
      role: 'human' as const, id: String(i), author: 'lin', text: '甲'.repeat(798 + i), at: String(10 - i),
    }))
    const preview = discussionPreview(history)
    expect(preview.map(m => m.id)).toEqual(['2', '3', '4', '5', '6', '7', '8', '9'])
    expect(preview[0]?.truncated).toBe(false)
    expect(preview[1]?.truncated).toBe(true)
    expect(preview.at(-1)?.text).toHaveLength(800)
    expect(history[9]?.text).toHaveLength(807)
    expect(discussionPreview([])).toEqual([])
  })

  it('聊天消息不携带其他模式的目标，空白不能发送', () => {
    expect(teamPost(draft, [workflow], [codex], 'req-1')).toEqual({ requestId: 'req-1', mode: 'chat', text: '确认进度' })
    expect(teamPost({ ...draft, text: ' \n ' }, [workflow], [codex], 'req-1')).toBeUndefined()
  })

  it('编排开发仅发送当前空间实际选中的流水线', () => {
    const task = { ...draft, mode: 'workflow' } as const
    expect(teamPost(task, [workflow], [codex], 'req-2')).toEqual({ requestId: 'req-2', mode: 'workflow', text: '确认进度', workflowId: 'delivery' })
    expect(teamPost({ ...task, includeDiscussion: true }, [workflow], [], 'req-2')).toMatchObject({ includeDiscussion: true })
    expect(teamPost({ ...draft, includeDiscussion: true }, [workflow], [], 'req-2')).not.toHaveProperty('includeDiscussion')
    expect(teamPost(task, [], [codex], 'req-2')).toBeUndefined()
    expect(teamPost({ ...task, workflowId: '' }, [workflow], [codex], 'req-2')).toBeUndefined()
  })

  it('设备页只预填设备与执行器，发送时仍须匹配当下在线的组合', () => {
    const selected = deviceDraft(new URLSearchParams('device=dev&harness=codex'))
    expect(selected).toMatchObject({ mode: 'vibe', text: '', nodeKey: nodeKey(codex) })
    expect(teamPost(selected, [], [codex], 'req')).toBeUndefined()
    expect(teamPost({ ...selected, text: '测试' }, [], [claude], 'req')).toBeUndefined()
    expect(deviceDraft(new URLSearchParams('device=dev'))).toEqual(initialDraft)
  })

  it('直接开发要求所选机器与 Harness 组合在线', () => {
    const task = { ...draft, mode: 'vibe' } as const
    expect(teamPost(task, [workflow], [codex, claude], 'req-3')).toEqual({ requestId: 'req-3', mode: 'vibe', text: '确认进度', nodeId: 'dev', harness: 'codex' })
    expect(teamPost({ ...task, nodeKey: nodeKey(claude) }, [], [codex, claude], 'req-3')).toBeUndefined()
    expect(teamPost(task, [], [{ ...codex, online: false }, { ...claude, online: true }], 'req-3')).toBeUndefined()
  })

  it('确认有 member 或更高权限才开放写入，演示始终只读', () => {
    const viewer = (role?: SpaceMember['role']): Viewer => ({ id: 'lin', name: '小林', member: role ? { id: 'lin', name: '小林', role } : undefined })
    expect(canPostTeam(undefined, false)).toBe(false)
    expect(canPostTeam(viewer(), false)).toBe(false)
    expect(canPostTeam(viewer('viewer'), false)).toBe(false)
    for (const role of ['member', 'maintainer', 'owner'] as const) {
      expect(canPostTeam(viewer(role), false)).toBe(true)
      expect(canPostTeam(viewer(role), true)).toBe(false)
    }
  })
})
