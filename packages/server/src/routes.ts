import { feishuBindingRoutes, type FeishuBindings } from './feishu-bindings.js'
import { catalogHarnesses, legacyCatalog } from './harness-catalog.js'
import { pairingMatrix } from './pairings.js'
import { harnessCatalogInfo } from '@meshonal/harness'
import { automationRoutes, type AutomationCallbacks } from './automation-routes.js'
import { agentRoutes } from './agent-routes.js'
import { runtimeRoutes, type RuntimeCallbacks } from './runtime-routes.js'
import { qualityRoutes } from './quality-routes.js'
import { rsiRoutes } from './rsi-routes.js'
import { runInsightRoutes } from './run-insight-routes.js'
import { nodeSessionRoutes } from './node-session-routes.js'
import { governanceRoutes } from './governance-routes.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isUtf8 } from 'node:buffer'
import path from 'node:path'
import { artifactDiff, submitAnnotationBatch, verifyArtifactAnchor, runLiveness, nodeActivity, budgetStatus, qualityMetrics, summarizeUsage, runDelivery, runReceipt, renderPrReceiptMarkdown, enrichAttentionItems, loadRunGraph, markArtifactEdited, listArtifactHistory, setArtifactFinal, buildRunGraph, stageProgress, createInsights, type AnnotationBatchSubmitRequest, type ArtifactComment, type ArtifactContent, type AttentionItem, type EventType, type ProjectStores, type ReviewIssue, type TextAnchor } from '@meshonal/core'
import { actor, artifactPath, body, HttpError, integer, relativePath, safeId, text } from './http.js'
import { registerEvalRoutes } from './eval-routes.js'
import { commandExecutor, m3Routes, type M3Callbacks } from './m3-routes.js'
import type { CatalogCallbacks } from './catalog.js'
import { artifactList, nodeDetail, overview, requirement, requirementRuns, run, summaries, runSummaries, workflow } from './read-model.js'
import { createRouter } from './router.js'
import type { PreviewServer } from './preview.js'
import { serialize } from './stale.js'
import { stream } from './stream.js'
import { spaceRoutes, type LeadMention } from './space-routes.js'
import { skillRoutes } from './skill-routes.js'
import { workflowRoutes } from './workflow-routes.js'
import { registerKnowledgeRoutes } from './knowledge-routes.js'
import { createSecretResolver } from '@meshonal/knowledge'
import { crudRoutes } from './crud-routes.js'
import { spaceId, workflowSource } from './space.js'
import type { WorkflowStore } from '@meshonal/workflow-source'
import { enqueueTeamJob, teamJobs, teamNodes } from './team-hub.js'
import { teamRoomRoutes } from './team-room.js'
import type { TeamAdmissions } from './team-admissions.js'
import type { SshDeviceManager } from './team-ssh.js'
import { teamDeviceRoutes } from './team-device-routes.js'
import { goalRoutes, type GoalCallbacks } from './goal-routes.js'

export interface RequestContext {
  stores: ProjectStores
  request: IncomingMessage
  response: ServerResponse
  url: URL
  params: Record<string, string>
}

export type Handler = (context: RequestContext) => Promise<unknown> | unknown
export const STREAMING = Symbol('streaming')

export function routes(connections: Set<() => void>, onAnswer?: (item: AttentionItem) => void | Promise<void>, catalog: CatalogCallbacks & M3Callbacks & RuntimeCallbacks & AutomationCallbacks & GoalCallbacks & { preview?: PreviewServer; feishu?: { bindings: FeishuBindings; configured: boolean }; teamAdmissions?: TeamAdmissions; sshDevices?: SshDeviceManager; linkBundle?: import('./link-bundle.js').LinkBundleProvider; accountDevices?: import('./account-devices.js').AccountDevices } = {}, onLeadMention?: LeadMention) {
  const router = createRouter<Handler>()
  const add = router.add
  const { execute } = commandExecutor(catalog)
  const workflows = new Map<string, WorkflowStore>()
  automationRoutes(add, catalog)
  agentRoutes(add, catalog)
  runtimeRoutes(add, catalog)
  qualityRoutes(add, catalog)
  goalRoutes(add, catalog)
  rsiRoutes(add)
  runInsightRoutes(add)
  nodeSessionRoutes(add, { resolveRuntime: catalog.resolveRuntime, connections })
  registerKnowledgeRoutes(add, { connections })
  crudRoutes(add, catalog)
  spaceRoutes(add, connections, onLeadMention, catalog)
  if (catalog.feishu) feishuBindingRoutes(add, catalog.feishu.bindings, catalog.feishu.configured)
  if (catalog.teamAdmissions) teamDeviceRoutes(add, catalog.teamAdmissions, catalog.sshDevices, catalog.linkBundle, catalog.accountDevices)
  teamRoomRoutes(add, catalog, { enqueueTeamJob, teamJobs, teamNodes }, catalog.teamAdmissions
    ? async (stores) => {
      const space = spaceId(stores)
      const [links, env] = [await catalog.teamAdmissions!.read(space), catalog.teamAdmissions!.env.get(space)]
      const meta = new Map<string, { displayName?: string; platform?: 'mac' | 'linux'; tags?: string[] }>()
      for (const entry of env?.values() ?? []) meta.set(entry.nodeId, { displayName: entry.displayName, platform: entry.platform, tags: entry.tags })
      for (const entry of links?.values() ?? []) if (!meta.has(entry.nodeId)) meta.set(entry.nodeId, { displayName: entry.displayName, platform: entry.platform, tags: entry.tags })
      return meta
    }
    : undefined)
  skillRoutes(add, catalog.resolveRuntime)
  m3Routes(add, catalog)
  registerEvalRoutes(add, catalog.resolveRuntime ?? (() => { throw new HttpError(501, '未接入评测运行时') }), catalog, connections)
  workflowRoutes(add, connections, (stores) => {
    let store = workflows.get(stores.paths.workflows)
    if (!store) { store = workflowSource(stores); workflows.set(stores.paths.workflows, store) }
    return store
  }, catalog.resolveRuntime)
  add('GET', '/api/project', ({ stores }) => overview(stores))
  add('GET', '/api/requirements', ({ stores, url }) => summaries(stores, url.searchParams.get('archived') === '1'))
  add('GET', '/api/requirements/:id', async ({ stores, params }) => {
    const [info, artifacts] = await Promise.all([requirementRuns(stores, params.id!), artifactList(stores, params.id!)])
    return { ...info, artifacts }
  })
  add('GET', '/api/requirements/:id/runs', ({ stores, params }) => requirementRuns(stores, params.id!))
  add('GET', '/api/requirements/:id/artifacts', ({ stores, params }) => artifactList(stores, params.id!))
  add('GET', '/api/requirements/:id/artifact', async ({ stores, params, url }): Promise<ArtifactContent> => {
    await requirement(stores, params.id!)
    const path = artifactPath(url.searchParams.get('path'))
    const requestedVersion = integer(url.searchParams.get('version'), 'version', 1)
    const record = (await listArtifactHistory(stores, params.id!)).find((item) => item.path === path)
    const version = requestedVersion ?? record?.versions.at(-1)?.version
    const found = record?.versions.find((item) => item.version === version)
    if (!record || version === undefined || !found) throw new HttpError(404, '产物或版本不存在')
    const content = await stores.workspaces.readArtifact({ workspace: params.id!, path, version })
    if (!content) throw new HttpError(404, '产物内容不存在')
    const encoding = isUtf8(content) && !content.includes(0) ? 'utf8' : 'base64'
    return { path, version, mediaType: record.mediaType, content: content.toString(encoding), encoding, derivedFrom: found.derivedFrom }
  })
  add('PUT', '/api/requirements/:id/artifact', async ({ stores, params, url, request }) => {
    await requirement(stores, params.id!)
    const path = artifactPath(url.searchParams.get('path'))
    const input = await body(request)
    const content = text(input.content, 'content', true)
    const reason = text(input.reason, 'reason')
    if (input.impact !== undefined && !['cosmetic', 'semantic'].includes(String(input.impact))) throw new HttpError(400, 'impact 不合法')
    return serialize(stores.projectDir, async () => {
      const record = (await listArtifactHistory(stores, params.id!)).find((item) => item.path === path)
      const author = actor(request, stores)
      const ref = await stores.workspaces.writeArtifact({ ref: { workspace: params.id!, path }, content, reason, author, kind: record?.kind ?? 'other', title: record?.title, tags: record?.tags })
      // 已锁定最终版时，保存新草稿版本不立即让依赖最终版的下游节点过期；重新设为最终版时再触发下游更新。
      const effectiveImpact = record?.final ? 'cosmetic' : (input.impact as 'cosmetic' | 'semantic' | undefined)
      const staleNodes = ref.version === record?.versions.at(-1)?.version ? [] : await markArtifactEdited(stores, ref, author, reason, effectiveImpact)
      return { version: ref.version, staleNodes }
    })
  })
  add('PUT', '/api/requirements/:id/artifact/final', async ({ stores, params, url, request }) => {
    await requirement(stores, params.id!)
    const path = artifactPath(url.searchParams.get('path'))
    const input = await body(request)
    const rawVersion = input.version
    if (rawVersion !== null && (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 1)) {
      throw new HttpError(400, 'version 必须是正整数或 null')
    }
    if (input.slot !== undefined && (typeof input.slot !== 'string' || !input.slot.trim())) {
      throw new HttpError(400, 'slot 必须是非空字符串')
    }
    if (input.reason !== undefined && typeof input.reason !== 'string') {
      throw new HttpError(400, 'reason 必须是字符串')
    }
    return serialize(stores.projectDir, async () => {
      const author = actor(request, stores)
      const reason = typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : rawVersion === null ? `取消 ${path} 的最终版标记` : `标记 ${path} v${rawVersion} 为最终版`
      let result: Awaited<ReturnType<typeof setArtifactFinal>>
      try {
        result = await setArtifactFinal(stores, {
          workspace: params.id!,
          path,
          version: rawVersion,
          slot: typeof input.slot === 'string' ? input.slot.trim() : undefined,
          actor: author,
          reason,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new HttpError(message.includes('不存在') ? 404 : 400, message)
      }
      const staleNodes = rawVersion === null
        ? []
        : await markArtifactEdited(stores, { workspace: params.id!, path, version: rawVersion }, author, reason, 'semantic')
      return { ...result, staleNodes }
    })
  })
  add('GET', '/api/requirements/:id/artifacts/diff', async ({ stores, params, url }) => {
    await requirement(stores, params.id!)
    const path = artifactPath(url.searchParams.get('path'))
    const from = url.searchParams.has('from') ? integer(url.searchParams.get('from'), 'from') : undefined
    const to = url.searchParams.has('to') ? integer(url.searchParams.get('to'), 'to') : undefined
    try {
      return await artifactDiff(stores, params.id!, path, from, to)
    } catch (error) {
      throw new HttpError(404, error instanceof Error ? error.message : String(error))
    }
  })
  add('GET', '/api/requirements/:id/comments', async ({ stores, params, url }) => {
    await requirement(stores, params.id!)
    const path = url.searchParams.has('path') ? artifactPath(url.searchParams.get('path')) : undefined
    return stores.workspaces.listComments(params.id!, path)
  })
  add('POST', '/api/requirements/:id/comments', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = await body(request)
    const path = artifactPath(input.path)
    if (typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 1) throw new HttpError(400, 'version 必须是正整数')
    const version = input.version
    const content = text(input.body, 'body')
    const record = (await listArtifactHistory(stores, params.id!)).find((item) => item.path === path)
    if (!record?.versions.some((item) => item.version === version)) throw new HttpError(404, '产物或版本不存在')
    const kind = typeof input.kind === 'string' && ['comment', 'redline', 'replace', 'question'].includes(input.kind) ? (input.kind as ArtifactComment['kind']) : undefined
    const anchor = input.anchor && typeof input.anchor === 'object' ? (input.anchor as TextAnchor) : undefined
    const replacement = typeof input.replacement === 'string' ? input.replacement : undefined
    const severity = typeof input.severity === 'string' && ['blocker', 'major', 'minor', 'nit'].includes(input.severity) ? (input.severity as ReviewIssue['severity']) : undefined
    const batchId = typeof input.batchId === 'string' && input.batchId.trim() ? input.batchId.trim() : undefined
    let anchorStatus: ArtifactComment['anchorStatus']
    if (anchor?.scope === 'artifact') {
      const buf = await stores.workspaces.readArtifact({ workspace: params.id!, path, version })
      anchorStatus = verifyArtifactAnchor(anchor, buf ? buf.toString('utf8') : '').status
    }
    return stores.workspaces.addComment(params.id!, {
      path,
      version,
      body: content,
      author: actor(request, stores),
      ...(kind ? { kind } : {}),
      ...(anchor ? { anchor } : {}),
      ...(replacement !== undefined ? { replacement } : {}),
      ...(severity ? { severity } : {}),
      ...(batchId ? { batchId } : {}),
      ...(anchorStatus ? { anchorStatus } : {}),
    })
  })
  add('POST', '/api/requirements/:id/annotations/batch', async ({ stores, params, request }) => {
    await requirement(stores, params.id!)
    const input = await body(request)
    if (!Array.isArray(input.items) || input.items.length === 0) throw new HttpError(400, 'items 不能为空')
    const batchReq: AnnotationBatchSubmitRequest = {
      requirementId: params.id!,
      items: input.items as AnnotationBatchSubmitRequest['items'],
      target: input.target && typeof input.target === 'object' ? (input.target as AnnotationBatchSubmitRequest['target']) : undefined,
      summary: typeof input.summary === 'string' ? input.summary : undefined,
      reason: typeof input.reason === 'string' ? input.reason : undefined,
    }
    const target = batchReq.target
    if (target?.runId && (await run(stores, target.runId)).requirementId !== params.id) throw new HttpError(400, '批注的目标运行不属于此需求')
    if (target?.kind === 'human') {
      const pending = await stores.attention.list({ requirementId: params.id!, pending: true })
      if (!target.requestId || !pending.some(item => item.requestId === target.requestId && item.form === 'approve' && (!target.runId || item.runId === target.runId))) {
        throw new HttpError(400, '批注驳回需要此需求尚未完成的审批待办')
      }
    }
    return submitAnnotationBatch(stores, batchReq, actor(request, stores), {
      answerHuman: async (requestId, feedback) => {
        const item = await execute(stores, request, 'attention.answer', { requestId, decision: 'reject', answer: feedback }, batchReq.reason ?? '人工批注驳回') as AttentionItem
        if (!catalog.getCommands && item.kind !== 'assumption') await onAnswer?.(item)
      },
      ...(onLeadMention ? { notifyLead: async (requirementId, feedback, by, batchId) => {
        await stores.chat.ensureRoom(requirementId)
        const message = await stores.chat.post(requirementId, { author: by, kind: 'text', mentions: ['lead'], text: `[行内评审批注 ${batchId}]\n${feedback}` })
        void Promise.resolve().then(() => onLeadMention(requirementId, message)).catch(async () => {
          await stores.chat.post(requirementId, { author: { type: 'system', id: 'server' }, kind: 'system', text: `批次 ${batchId} 的 Lead 回合未成功，请在需求群重试。` })
        }).catch(() => {})
      } } : {}),
    })
  })
  add('GET', '/api/requirements/:id/trace', async ({ stores, params }) => {
    await requirement(stores, params.id!)
    return createInsights(stores).traceGraph(params.id!)
  })
  add('GET', '/api/requirements/:id/metrics', async ({ stores, params }) => {
    await requirement(stores, params.id!)
    return createInsights(stores).metrics(params.id!)
  })
  add('GET', '/api/runs', ({ stores, url }) => {
    const id = url.searchParams.get('requirement')
    return stores.runs.list(id === null ? undefined : { requirementId: safeId(id) }).then((runs) => runSummaries(stores, runs))
  })
  // 运行做出来的东西（docs/design/17）：集成分支、是否已合进默认分支、能直接打开的网页
  add('GET', '/api/runs/:runId/delivery', async ({ stores, params }) => (await runDelivery(stores, await run(stores, params.runId!))) ?? null)
  // 交付回执（docs/design/50 §5）：缺条件时 409 说明缺什么
  add('GET', '/api/runs/:runId/receipt', async ({ stores, params }) => {
    await run(stores, params.runId!)
    try { return { markdown: renderPrReceiptMarkdown(await runReceipt(stores, params.runId!)) } }
    catch (error) { throw new HttpError(409, (error as Error).message) }
  })
  // 打开成品里的一个网页：登记集成工作树，跳到预览端口
  add('GET', '/api/runs/:runId/preview', async ({ stores, params, url, request, response }) => {
    if (!catalog.preview) throw new HttpError(501, '没有启用成品预览')
    const state = await run(stores, params.runId!)
    const delivery = await runDelivery(stores, state)
    if (!delivery) throw new HttpError(404, '这次运行没有可打开的成品（没有集成工作树，或已经清理）')
    const file = (url.searchParams.get('path') ?? delivery.entries[0] ?? '').replace(/^\/+/, '')
    if (!file || file.split('/').some((part) => part === '..' || part.startsWith('.'))) throw new HttpError(400, '预览路径不合法')
    response.writeHead(302, { location: await catalog.preview.url(path.join(stores.projectDir, delivery.path), file, request.headers.host ?? '127.0.0.1'), 'cache-control': 'no-store' })
    response.end()
    return STREAMING
  })
  add('GET', '/api/runs/:runId', async ({ stores, params }) => {
    const state = await run(stores, params.runId!)
    const snapshot = await workflow(stores, state.runId)
    const [records, events] = await Promise.all([loadRunGraph(stores, state.runId), stores.events.read(state.runId)])
    const graph = buildRunGraph(snapshot, state, records, events)
    for (const node of graph.nodes) if (state.nodes[node.id]?.status === 'running' && ['agent', 'judge'].includes(node.kind)) node.activity = nodeActivity(events.filter(e => e.nodeId === node.id))
    return { run: state, ...(await runLiveness(stores, state.runId, state) === 'interrupted' ? { interrupted: true } : {}), budget: budgetStatus(state, events), quality: await qualityMetrics(events, { store: stores.workspaces, requirementId: state.requirementId }), usage: summarizeUsage(events), stages: stageProgress(snapshot, state, records), workflow: { id: snapshot.id, title: snapshot.title, version: snapshot.version, stages: snapshot.stages }, graph }
  })
  add('GET', '/api/runs/:runId/events', async ({ stores, params, url }) => {
    await run(stores, params.runId!)
    const nodeId = url.searchParams.has('node') ? relativePath(url.searchParams.get('node')) : undefined
    // types 只取这些类型、last 只要最后 N 条：长运行的完整日志可能几百 MB，界面不能整份下载。
    const types = url.searchParams.get('types')?.split(',').filter(Boolean) as EventType[] | undefined
    const last = integer(url.searchParams.get('last'), 'last', 1)
    const events = await stores.events.read(params.runId!, { afterSeq: integer(url.searchParams.get('after'), 'after'), nodeId, types })
    return last === undefined ? events : events.slice(-last)
  })
  add('GET', '/api/runs/:runId/stream', async ({ stores, params, url, response, request }) => {
    await run(stores, params.runId!)
    // ?from=tail：只推之后的新事件（界面只拿它当"有变化"信号，长运行的历史可能几十万条）；断线重连带 Last-Event-ID 时按游标补。
    const cursor = url.searchParams.get('after') ?? (typeof request.headers['last-event-id'] === 'string' ? request.headers['last-event-id'] : null)
    const after = cursor === null && url.searchParams.get('from') === 'tail' ? 'tail' : integer(cursor, 'after') ?? 0
    await stream(stores.events, params.runId!, after, response, connections)
    return STREAMING
  })
  add('GET', '/api/runs/:runId/nodes/:nodeId', ({ stores, params }) => nodeDetail(stores, params.runId!, params.nodeId!))
  add('GET', '/api/runs/:runId/audit', async ({ stores, params }) => {
    await run(stores, params.runId!)
    return stores.events.verify(params.runId!)
  })
  add('GET', '/api/attention', async ({ stores, url }) => {
    const pending = url.searchParams.get('pending')
    if (pending !== null && pending !== '0' && pending !== '1') throw new HttpError(400, 'pending 必须是 0 或 1')
    return enrichAttentionItems(stores, await stores.attention.list({ pending: pending === '1' }))
  })
  add('POST', '/api/attention/:requestId', async ({ stores, params, request }) => {
    const input = await body(request)
    const decision = input.decision === undefined ? undefined : text(input.decision, 'decision')
    const answer = input.answer === undefined ? undefined : text(input.answer, 'answer')
    const note = input.note === undefined ? undefined : text(input.note, 'note')
    if (decision === undefined && answer === undefined) throw new HttpError(400, 'decision 或 answer 至少填写一项')
    const item = await execute(stores, request, 'attention.answer', { requestId: params.requestId, decision, answer, ...(note === undefined ? {} : { note }) }, typeof input.reason === 'string' ? input.reason : '人工回答待办') as AttentionItem
    // 接入运行时命令后，attention.answer 已负责续跑；回调只用于没有运行时的存储模式。
    if (!catalog.getCommands && item.kind !== 'assumption') await onAnswer?.(item)
    return item
  })
  add('GET', '/api/pairings', async ({ stores }) => {
    const rows = catalog.resolveRuntime || catalog.getHarnesses || catalog.getCatalog ? await catalogHarnesses(stores, catalog) : undefined
    if (!rows) throw new HttpError(501, '未接入运行时 harnesses 目录')
    return pairingMatrix(stores.config, rows, catalog.bridge)
  })
  add('GET', '/api/harnesses', async ({ stores, url }) => {
    const includeTest = url.searchParams.get('includeTest') === '1'
    const rows = catalog.resolveRuntime || catalog.getHarnesses || catalog.getCatalog ? await catalogHarnesses(stores, catalog) : undefined
    if (!rows) throw new HttpError(501, '未接入运行时 harnesses 目录')
    return rows.map(row => harnessCatalogInfo(row, stores.config)).filter(row => includeTest || !row.testOnly)
  })
  add('GET', '/api/models', ({ stores }) => {
    if (catalog.getModels) return catalog.getModels(stores)
    if (catalog.getCatalog) return legacyCatalog(stores, catalog).then((value) => value.models)
    throw new HttpError(501, '未接入运行时 models 目录')
  })
  governanceRoutes(add)
  return router
}
