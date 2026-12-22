import type { RunState, WorkflowSnapshot } from '../types.js'
import { buildRunGraph, stageProgress } from './graph.js'

export interface DerivedRequirementState {
  status: 'active' | 'blocked'
  stage?: string
  /** 主流程按要求跑到头：每个阶段都完成、最终阶段的人工节点没有拒绝。跑到头不等于交付。 */
  finished: boolean
  /** 最终阶段有人工节点且全部批准（或给了实际回答）。没有人工节点时是 false：没人签过字。 */
  signedOff: boolean
}

/** 只回答"这次运行走到哪了"。需求算不算交付要再看验收和准出，见 insights/lifecycle.ts。 */
export function deriveRequirementState(snapshot: WorkflowSnapshot, latestRun: RunState): DerivedRequirementState {
  const stages = stageProgress(snapshot, latestRun)
  const stage = stages.find((item) => item.status !== 'done')?.id ?? stages.at(-1)?.id
  const nodes = buildRunGraph(snapshot, latestRun).nodes
  if (latestRun.status === 'failed' || latestRun.status === 'cancelled'
    || Object.values(latestRun.nodes).some((node) => ['blocked', 'failed', 'cancelled'].includes(node.status))) return { status: 'blocked', stage, finished: false, signedOff: false }
  // 全跳过、没有最终阶段或只有部分阶段完成都不算跑到头。
  const last = stages.at(-1)
  const finalHumans = nodes.filter((node) => node.stage === last?.id && node.kind === 'human')
  const finalHumansApproved = finalHumans.every((node) => {
    const result = latestRun.nodes[node.id]?.result as { decision?: string; answer?: string } | undefined
    if (node.status !== 'succeeded') return false
    if (result?.decision === 'approve') return true
    if (result?.decision !== undefined && result.decision !== 'choice') return false
    return typeof result?.answer === 'string' && result.answer.trim() !== ''
  })
  const finished = latestRun.status === 'succeeded' && finalHumansApproved && last?.status === 'done'
    && stages.every((item) => item.status === 'done')
    && nodes.some((node) => node.stage === last.id && node.status === 'succeeded')
  return { status: 'active', stage, finished, signedOff: finished && finalHumans.length > 0 }
}
