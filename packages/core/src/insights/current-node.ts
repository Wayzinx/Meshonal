import type { RequirementFlow, RequirementOutcome, RequirementSummary, RunDetail } from '../api.js'
import type { NodeStatus, RunState } from '../types.js'

/** 取最里层的节点，而不是包住它的 loop / planner。 */
function leavesOf(run: RunState, graph: RunDetail['graph'], statuses: NodeStatus[]) {
  const matched = graph.nodes.filter(node => statuses.includes(run.nodes[node.id]?.status ?? node.status))
  return matched.filter(node => !matched.some(other => other.parent === node.id))
}

export function currentNode(run: RunState, graph: RunDetail['graph']): RequirementSummary['current'] {
  const leaf = leavesOf(run, graph, ['running', 'waiting_human'])
  // 优先呈现需要人决策的节点，其次是真在干活的，都没有才说在排队
  const node = leaf.find(node => (run.nodes[node.id]?.status ?? node.status) === 'waiting_human')
    ?? leaf.find(node => !run.nodes[node.id]?.waiting) ?? leaf[0]
  if (!node) return undefined
  const { status = node.status, waiting } = run.nodes[node.id] ?? {}
  return { runId: run.runId, nodeId: node.id, title: node.title, status, ...(status === 'running' && waiting ? { waiting } : {}) }
}

const REASON_MAX = 160
/** 报错的第一句话：后面往往是处理建议或整段输出，清单里放不下。 */
function firstLine(text: string | undefined): string | undefined {
  const line = text?.split('\n').map(part => part.trim()).find(Boolean)
  return line && line.length > REASON_MAX ? `${line.slice(0, REASON_MAX)}…` : line
}

/** 流程停在哪、为什么。被上游拖住的节点（blocked）排在真正出错的节点后面。 */
export function stuckNode(run: RunState, graph: RunDetail['graph'], flow: RequirementFlow): RequirementOutcome['stuck'] {
  if (flow === 'interrupted') {
    const node = leavesOf(run, graph, ['running'])[0]
    return { runId: run.runId, ...(node ? { nodeId: node.id, title: node.title } : {}), reason: '执行它的进程已经退出' }
  }
  if (flow !== 'blocked' || run.status === 'cancelled') return undefined
  const node = (['failed', 'cancelled', 'blocked'] as const).map(status => leavesOf(run, graph, [status])[0]).find(Boolean)
  const reason = node && firstLine(run.nodes[node.id]?.error)
  return { runId: run.runId, ...(node ? { nodeId: node.id, title: node.title } : {}), ...(reason ? { reason } : {}) }
}
