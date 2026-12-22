import { runLiveness, nodeQuality, nodeChanges, recipeOf, currentNode, enrichAttentionItems, reviewDetail, addUsage, loadRunGraph, buildRunGraph, createInsights, runDigest, stageProgress, summarizeRun, classifyRunRole, isBtwRun, plainSummary, resolvePrimaryWorkflow, type ArtifactListItem, type NodeDetail, type DailyActivity, type ProjectOverview, type ProjectStores, type Requirement, type RequirementRuns, type RequirementSummary, type RunSpark, type RunState, type SnapshotNode, type Usage, type EventPayloads, type WorkflowSnapshot } from '@meshonal/core'
import { HttpError, relativePath, runId as validRunId, safeId } from './http.js'
import { readGoalView, requirementGroup, requirementLifecycle, spaceNeeds, type RequirementGroup, type RequirementSummaryWithGoal } from '@meshonal/core'
import { knowledgeRisks } from '@meshonal/knowledge'
import { spaceId } from './space.js'

export async function requirement(stores: ProjectStores, id: string): Promise<Requirement> {
  const value = await stores.workspaces.getRequirement(safeId(id))
  if (!value) throw new HttpError(404, '需求不存在')
  return value
}

export async function run(stores: ProjectStores, id: string): Promise<RunState> {
  const value = await stores.runs.get(validRunId(id))
  if (!value) throw new HttpError(404, '运行不存在')
  return value
}

export async function workflow(stores: ProjectStores, id: string): Promise<WorkflowSnapshot> {
  const value = await stores.runs.getWorkflow(id)
  if (!value) throw new Error(`运行 ${id} 缺少 workflow 快照`)
  return value
}

export async function summary(stores: ProjectStores, item: Requirement): Promise<RequirementSummary> {
  return (await summaryWithRuns(stores, item)).summary
}

/** 需求摘要，外加它全部运行与每次运行的用量（总览算每日活动用，避免再读一遍事件）。 */
async function summaryWithRuns(stores: ProjectStores, item: Requirement) {
  const [attention, metrics, { status, stage, outcome, goal, runs, snapshot, primary: { primaryWorkflowId, primaryRun, latestSubflowRun } }] = await Promise.all([
    stores.attention.list({ pending: true, requirementId: item.id }),
    createInsights(stores).metrics(item.id),
    requirementLifecycle(stores, item),
  ])
  if (primaryRun && !snapshot) throw new Error(`运行 ${primaryRun.runId} 缺少 workflow 快照`)
  const records = primaryRun ? await loadRunGraph(stores, primaryRun.runId) : []
  const graph = primaryRun && snapshot ? buildRunGraph(snapshot, primaryRun, records) : undefined
  const stages = primaryRun && snapshot ? stageProgress(snapshot, primaryRun, records) : []
  const value: RequirementSummaryWithGoal = {
    ...item,
    status,
    stage,
    outcome,
    goal,
    stages,
    recentWorkflowStages: stages,
    latestRunId: primaryRun?.runId,
    primaryWorkflowId,
    primaryWorkflowTitle: snapshot?.title,
    primaryRunId: primaryRun?.runId,
    latestSubflowRunId: latestSubflowRun?.runId,
    pendingAttention: attention.length,
    usage: metrics.usage,
    quality: metrics.quality,
    tier: primaryRun?.route?.tier,
    current: primaryRun && graph ? currentNode(primaryRun, graph) : undefined,
    recentRuns: await recentRuns(stores, runs, metrics.runUsage ?? {}),
  }
  return { summary: value, runs, runUsage: metrics.runUsage ?? {} }
}

/** Lead 自己的运行与它派发的任务归为 BTW，不算流水线主运行。 */
const isTaskRun = (run: RunState) => isBtwRun(run)
const tokensOf = (usage?: Usage) => (usage ? usage.inputTokens + usage.outputTokens : 0)
const byStart = (a: RunState, b: RunState) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId)

/** 最近 12 次运行（含任务运行），需求行的迷你柱用。 */
function recentRuns(stores: ProjectStores, runs: RunState[], usage: Record<string, Usage>): Promise<RunSpark[]> {
  return Promise.all([...runs].sort(byStart).slice(-12).map(async (run) => ({
    runId: run.runId, status: run.status, startedAt: run.startedAt, tokens: tokensOf(usage[run.runId]), kind: isTaskRun(run) ? 'task' as const : 'workflow' as const,
    ...(await runLiveness(stores, run.runId, run) === 'interrupted' ? { interrupted: true as const } : {}),
  })))
}

const localDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

/** 最近 14 天每天开始的运行数与其 Token（无活动的天补 0），读数格迷你折线用。 */
export function dailyActivity(runs: RunState[], usage: Record<string, Usage>, now = new Date(), days = 14): DailyActivity[] {
  const series = Array.from({ length: days }, (_, i) => ({ day: localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1 - i))), runs: 0, tokens: 0 }))
  const index = new Map(series.map((entry) => [entry.day, entry]))
  for (const run of runs) {
    const entry = index.get(localDay(new Date(run.startedAt)))
    if (entry) { entry.runs++; entry.tokens += tokensOf(usage[run.runId]) }
  }
  return series
}

export async function summaries(stores: ProjectStores, archived = false): Promise<RequirementSummary[]> {
  return (await withRuns(stores, archived)).map((item) => item.summary)
}

async function withRuns(stores: ProjectStores, archived = false) {
  return Promise.all((await stores.workspaces.listRequirements()).filter((item) => archived || item.status !== 'archived').map((item) => summaryWithRuns(stores, item)))
}

export async function overview(stores: ProjectStores): Promise<ProjectOverview> {
  const [visible, attention, runs] = await Promise.all([withRuns(stores), stores.attention.list({ pending: true }), stores.runs.list()])
  const requirements = visible.map((item) => item.summary)
  // 每日活动只算看得见的需求（与 totals.usage 同口径）
  const daily = dailyActivity(visible.flatMap((item) => item.runs), Object.assign({}, ...visible.map((item) => item.runUsage)))
  const usage = requirements.reduce((total, item) => addUsage(total, item.usage), { inputTokens: 0, outputTokens: 0 })
  const quality = requirements.reduce((sum, item) => {
    sum.verified += item.quality?.verified ?? 0; sum.intercepted += item.quality?.intercepted ?? 0
    for (const key of Object.keys(sum.interceptedBy) as Array<keyof typeof sum.interceptedBy>) sum.interceptedBy[key] += item.quality?.interceptedBy[key] ?? 0
    return sum
  }, { verified: 0, intercepted: 0, interceptedBy: { gate: 0, review: 0, judge: 0, completion: 0, fingerprint: 0 } })
  const groups = requirements.map(requirementGroup), count = (group: RequirementGroup) => groups.filter((item) => item === group).length
  const pending = attention.filter((item) => requirements.some((req) => req.id === item.requirementId))
  const [enriched, needs] = await Promise.all([enrichAttentionItems(stores, pending), spaceNeeds({ id: spaceId(stores), stores }, { requirements, attention: pending }, new Date(), knowledgeRisks)])
  return { ...stores.config.project, requirements, attention: enriched, needs, totals: { requirements: requirements.length, active: count('active'), delivered: count('delivered'), blocked: count('blocked'), review: count('review'), runs: runs.length, usage, ...quality, daily } }
}

function definitions(nodes: SnapshotNode[], prefix = ''): Map<string, SnapshotNode> {
  const result = new Map<string, SnapshotNode>()
  for (const node of nodes) {
    const id = prefix + node.id
    result.set(id, node)
    if (node.body) for (const [key, value] of definitions(node.body, `${id}/`)) result.set(key, value)
  }
  return result
}

export async function nodeDetail(stores: ProjectStores, runId: string, nodeId: string): Promise<NodeDetail> {
  relativePath(nodeId)
  const state = await run(stores, runId)
  const snapshot = await workflow(stores, runId)
  const node = Object.hasOwn(state.nodes, nodeId) ? state.nodes[nodeId] : undefined
  const [events, context, artifacts] = await Promise.all([
    stores.events.read(runId, { nodeId }), stores.runs.getContext(runId, nodeId), stores.workspaces.listArtifacts(state.requirementId),
  ])
  const graphNode = buildRunGraph(snapshot, state, await loadRunGraph(stores, runId), events).nodes.find((item) => item.id === nodeId)
  if (!node || !graphNode) throw new HttpError(404, '节点不存在')
  const snapshots = definitions(snapshot.nodes)
  for (const expansion of state.expansions) {
    for (const [id, definition] of definitions(expansion.nodes ?? [])) snapshots.set(id, definition)
  }
  let prompt = snapshots.get(nodeId)?.prompt
  for (const event of events) {
    if (event.type === 'context.assembled') {
      const data = event.data as EventPayloads['context.assembled']
      if (!context.snapshots.some((item) => item.nodeId === data.nodeId && item.at === data.at)) context.snapshots.push(data)
    }
    if (event.type === 'context.compacted') {
      const data = event.data as EventPayloads['context.compacted']
      if (!context.compactions.some((item) => item.nodeId === data.nodeId && item.at === data.at)) context.compactions.push(data)
    }
    if (event.type === 'harness.message') {
      const data = event.data as EventPayloads['harness.message']
      if (data.role === 'user' && event.actor.type !== 'human') prompt = data.text
    }
  }
  context.snapshots.sort((a, b) => a.at.localeCompare(b.at))
  context.compactions.sort((a, b) => a.at.localeCompare(b.at))
  const verdicts = events.filter((event) => event.type === 'judge.verdict').flatMap((event) => (event.data as EventPayloads['judge.verdict']).verdicts)
  const recordedGate = events.filter((event) => event.type === 'gate.result').at(-1)?.data as EventPayloads['gate.result'] | undefined
  const gate = recordedGate ? { ...recordedGate, checks: recordedGate.checks.map(check => ({ ...check, status: check.status ?? (check.pass ? 'pass' as const : 'fail' as const) })) } : undefined
  const outputs: NodeDetail['outputs'] = []
  for (const ref of node.outputs) {
    const records = ref.workspace === state.requirementId ? artifacts : await stores.workspaces.listArtifacts(ref.workspace)
    const record = records.find((item) => item.path === ref.path)
    const version = ref.version ?? record?.versions.at(-1)?.version
    if (version === undefined) throw new Error(`节点输出缺少版本：${nodeId}/${ref.path}`)
    outputs.push({ path: ref.path, version, kind: record?.kind ?? 'other' })
  }
  const quality = await nodeQuality(stores, runId, nodeId)
  const changes = await nodeChanges(stores, runId, nodeId)
  return { ...quality, changes, state: node, recipe: recipeOf(events, nodeId), goal: snapshots.get(nodeId)?.goal, summary: node.summary && plainSummary(node.summary), completion: snapshots.get(nodeId)?.completion, completionChecks: node.checks, failures: node.failures, kind: graphNode.kind, title: graphNode.title, stage: graphNode.stage, role: graphNode.role, checks: snapshots.get(nodeId)?.checks, prompt, inputs: (node.inputs ?? []).map(({ path, version }) => ({ path, version })), outputs, context, review: await reviewDetail(stores, runId, nodeId), ...(verdicts.length ? { verdicts } : {}), ...(gate ? { gate } : {}), events }
}

export async function requirementRuns(stores: ProjectStores, id: string): Promise<RequirementRuns> {
  const item = await requirement(stores, id)
  const [info, runs] = await Promise.all([summary(stores, item), stores.runs.list({ requirementId: item.id })])
  return { ...info, runs: await runSummaries(stores, runs, { [item.id]: { primaryWorkflowId: info.primaryWorkflowId, primaryRunId: info.primaryRunId } }) }
}

export async function artifactList(stores: ProjectStores, id: string): Promise<ArtifactListItem[]> {
  const records = await stores.workspaces.listArtifacts((await requirement(stores, id)).id)
  return records.map((record) => ({ ...record, versions: record.versions.map(({ derivedFrom: _, ...version }) => version) }))
}

export async function runSummaries(
  stores: ProjectStores,
  states: RunState[],
  primaryByReq?: Record<string, { primaryWorkflowId?: string; primaryRunId?: string }>,
) {
  const resolvedPrimary = new Map<string, { primaryWorkflowId?: string; primaryRunId?: string }>(Object.entries(primaryByReq ?? {}))
  const missingReqIds = [...new Set(states.map((state) => state.requirementId).filter((id) => !resolvedPrimary.has(id)))]
  await Promise.all(missingReqIds.map(async (reqId) => {
    const reqItem = await stores.workspaces.getRequirement(reqId)
    const [reqRuns, goal] = await Promise.all([
      stores.runs.list({ requirementId: reqId }),
      reqItem ? readGoalView(stores, reqItem) : Promise.resolve(undefined),
    ])
    const resolved = resolvePrimaryWorkflow(reqItem, reqRuns, goal?.primaryWorkflow?.workflowId)
    resolvedPrimary.set(reqId, { primaryWorkflowId: resolved.primaryWorkflowId, primaryRunId: resolved.primaryRun?.runId })
  }))
  const messagesByReq = new Map<string, Awaited<ReturnType<ProjectStores['chat']['list']>>>()
  await Promise.all([...new Set(states.map((state) => state.requirementId))].map(async (reqId) => {
    messagesByReq.set(reqId, await stores.chat.list(reqId))
  }))
  return Promise.all(states.map(async (state) => {
    // 摘要只用到结束事件里的用量和派发事件，按事件文件与运行状态缓存，不必每次轮询都整份解析事件日志
    const [{ summary, dispatch }, snapshot] = await Promise.all([
      runDigest(stores, state, 'run-summary', (events) => ({
        summary: summarizeRun(state, events),
        dispatch: events.find((event) => event.type === 'task.dispatched' && (event.data as EventPayloads['task.dispatched']).taskRunId === state.runId)?.data as EventPayloads['task.dispatched'] | undefined,
      })),
      stores.runs.getWorkflow(state.runId).catch(() => undefined),
    ])
    const explicit = state as RunState & Pick<import('@meshonal/core').RunSummary, 'kind' | 'origin'>
    const messages = messagesByReq.get(state.requirementId) ?? []
    const taskMessage = messages.find((message) => message.refs?.taskRunId === state.runId && message.replyTo)
    const trigger = messages.find((message) => message.id === taskMessage?.replyTo)
    const origin = explicit.origin ?? (trigger ? { kind: 'chat' as const, messageId: trigger.id, by: trigger.author, title: dispatch?.title ?? taskMessage!.text } : undefined)
    const kind = explicit.kind ?? (state.workflowId.startsWith('task:') || taskMessage || dispatch ? 'task' as const : 'workflow' as const)
    const primary = resolvedPrimary.get(state.requirementId)
    const role = classifyRunRole({ ...state, kind }, primary?.primaryWorkflowId, primary?.primaryRunId)
    return {
      ...summary,
      ...(snapshot?.title ? { workflowTitle: snapshot.title } : {}),
      ...(await runLiveness(stores, state.runId, state) === 'interrupted' ? { interrupted: true as const } : {}),
      tier: state.route?.tier,
      kind,
      role,
      ...(state.parentRunId ? { parentRunId: state.parentRunId } : {}),
      ...(state.parentNodeId ? { parentNodeId: state.parentNodeId } : {}),
      ...(origin ? { origin } : {}),
    }
  }))
}
