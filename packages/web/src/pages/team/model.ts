import type { Viewer, WorkflowSummary } from '@meshonal/core'
import type { TeamMessage, TeamMode, TeamNode, TeamPost } from '../../api/team'

export interface TeamDraft {
  mode: TeamMode
  text: string
  includeDiscussion?: boolean
  workflowId: string
  nodeKey: string
}

export const initialDraft: TeamDraft = { mode: 'chat', text: '', workflowId: '', nodeKey: '' }
export const nodeKey = ({ id, harness }: Pick<TeamNode, 'id' | 'harness'>) => JSON.stringify([id, harness])

/** 同一台开发机的不同 Agent 共享设备 ID，派工时仍须按设备和 Agent 的组合选择。 */
export function teamDevices(nodes: readonly TeamNode[]) {
  const devices = new Map<string, { id: string; name: string; agents: Map<string, boolean> }>()
  for (const node of nodes) {
    const device = devices.get(node.id) ?? { id: node.id, name: node.displayName ?? node.id, agents: new Map<string, boolean>() }
    device.agents.set(node.harness, node.online || device.agents.get(node.harness) === true)
    devices.set(node.id, device)
  }
  const list = Array.from(devices.values(), ({ id, name, agents }) => ({
    id, name,
    online: [...agents].filter(([, online]) => online).map(([name]) => name),
    offline: [...agents].filter(([, online]) => !online).map(([name]) => name),
  }))
  return {
    list,
    online: list.filter(device => device.online.length > 0).length,
    available: list.reduce((sum, device) => sum + device.online.length, 0),
  }
}

/** 与服务端 formatDiscussion 一致，使用存储顺序，排除本次尚未发送的草稿。 */
export function discussionPreview(messages: readonly TeamMessage[]) {
  return messages.slice(-8).map(({ id, author, role, text, at }) => ({
    id, author, role, at, text: text.slice(0, 800), truncated: text.length > 800,
  }))
}

export function deviceDraft(query: URLSearchParams): TeamDraft {
  const id = query.get('device'), harness = query.get('harness')
  return id && harness ? { ...initialDraft, mode: 'vibe', nodeKey: nodeKey({ id, harness }) } : initialDraft
}

export function teamPost(draft: TeamDraft, workflows: readonly WorkflowSummary[], nodes: readonly TeamNode[], requestId: string): TeamPost | undefined {
  const text = draft.text.trim()
  if (!text) return
  const mode = draft.mode
  if (mode === 'chat') return { requestId, mode, text }
  if (mode === 'workflow') {
    if (workflows.some(({ id }) => id === draft.workflowId)) return { requestId, mode, text, workflowId: draft.workflowId, ...(draft.includeDiscussion ? { includeDiscussion: true } : {}) }
    return
  }
  const node = nodes.find((node) => node.online && nodeKey(node) === draft.nodeKey)
  if (node) return { requestId, mode, text, nodeId: node.id, harness: node.harness }
}

export function canPostTeam(viewer: Viewer | undefined, demo: boolean): boolean {
  const role = viewer?.member?.role
  return !demo && (role === 'owner' || role === 'maintainer' || role === 'member')
}
