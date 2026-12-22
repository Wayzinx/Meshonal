import type { RunExecutionTrace } from '../api.js'
import type { AttentionItem, ProjectStores } from '../interfaces.js'
import { loadRunGraph } from '../store/run-graph.js'
import type { ArtifactRecord } from '../types.js'
import { resumeChecks } from '../attention/resume-when.js'
import { buildAttentionTraceContext, buildExecutionTrace } from './execution-trace.js'

export async function withAttentionStaleness(stores: ProjectStores, items: AttentionItem[]): Promise<AttentionItem[]> {
  const workspaces = new Map<string, ArtifactRecord[]>()
  for (const id of new Set(items.flatMap((item) => (item.boundTo ?? []).map((ref) => ref.workspace)))) {
    workspaces.set(id, await stores.workspaces.listArtifacts(id))
  }
  return items.map((item) => ({ ...item, stale: (item.boundTo ?? []).some((ref) => {
    const latest = workspaces.get(ref.workspace)?.find((artifact) => artifact.path === ref.path)?.versions.at(-1)
    return ref.version !== undefined && latest !== undefined && latest.version > ref.version
  }) }))
}

/** 补齐待办的审批过期标记 + 上游 Agent 接力轨迹、卡点诊断与分组后的产物摘要（按 runId 缓存避免重复读事件）。 */
export async function enrichAttentionItems(stores: ProjectStores, items: AttentionItem[]): Promise<AttentionItem[]> {
  const base = await withAttentionStaleness(stores, items)
  if (!base.length) return base
  const traceCache = new Map<string, RunExecutionTrace | undefined>()
  const loadTrace = async (runId: string): Promise<RunExecutionTrace | undefined> => {
    if (traceCache.has(runId)) return traceCache.get(runId)
    try {
      const [state, snapshot] = await Promise.all([stores.runs.get(runId), stores.runs.getWorkflow(runId)])
      if (!state || !snapshot) { traceCache.set(runId, undefined); return undefined }
      const [events, records] = await Promise.all([stores.events.read(runId), loadRunGraph(stores, runId)])
      const trace = buildExecutionTrace(state, events, snapshot, records)
      traceCache.set(runId, trace)
      return trace
    } catch {
      traceCache.set(runId, undefined)
      return undefined
    }
  }
  const checks = base.some((item) => item.resumeWhen) ? await resumeChecks(stores) : {}
  return Promise.all(base.map(async (item) => ({
    ...item,
    ...(checks[item.requestId] ? { resumeCheck: checks[item.requestId] } : {}),
    traceContext: buildAttentionTraceContext(item, await loadTrace(item.runId)),
  })))
}
