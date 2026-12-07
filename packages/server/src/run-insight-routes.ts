import { buildExecutionTrace, exportOtelSpans, fromWorkflowTrace, generateGuidedReview, loadRunGraph, nodeChanges, nodeDiff, previewRewind, projectTraceForAI, rewind, runTimeline, type InvocationStart } from '@meshonal/core'
import { actor, artifactPath, body, HttpError, relativePath, text } from './http.js'
import { nodeDetail, run, workflow } from './read-model.js'
import type { Handler } from './routes.js'
import { qualityHandler } from './quality-routes.js'

export function runInsightRoutes(register: (method: string, path: string, handler: Handler) => void): void {
  const add: typeof register = (method, path, handler) => register(method, path, qualityHandler(handler))
  add('GET', '/api/runs/:runId/trace', async ({ stores, params, url }) => {
    const state = await run(stores, params.runId!)
    const [events, snap, records] = await Promise.all([
      stores.events.read(state.runId),
      workflow(stores, state.runId),
      loadRunGraph(stores, state.runId),
    ])
    const trace = buildExecutionTrace(state, events, snap, records)
    const format = url.searchParams.get('format') ?? 'human'
    const nodeParam = url.searchParams.get('nodeId') ?? undefined
    const nodeId = nodeParam ? relativePath(nodeParam) : undefined
    if (format === 'human') return trace
    if (format === 'ai') return projectTraceForAI(trace, { nodeId })
    if (format === 'canonical') return fromWorkflowTrace(trace, { workflowVersion: snap.version })
    if (format === 'otel') {
      const canonical = fromWorkflowTrace(trace, { workflowVersion: snap.version })
      return { traceId: canonical.traceId, spans: exportOtelSpans(canonical) }
    }
    throw new HttpError(400, `不支持的 trace format：${format}（可选 human / ai / otel / canonical）`)
  })
  add('GET', '/api/runs/:runId/timeline', async ({ stores, params }) => {
    const state = await run(stores, params.runId!)
    const events = await stores.events.read(state.runId)
    const result = runTimeline(state, events, await workflow(stores, state.runId))
    const starts = new Map(events.filter(e => e.type === 'invocation.started').map(e => { const data = e.data as InvocationStart; return [data.id, data] }))
    for (const lane of result.lanes) for (const invocation of lane.invocations ?? []) {
      const start = starts.get(invocation.id)
      if (start) { invocation.attempt = start.attempt; invocation.fallbackIndex = start.fallbackIndex }
    }
    return result
  })
  const node = '/api/runs/:runId/nodes/:nodeId'
  const checked = (handler: Handler): Handler => async context => {
    await run(context.stores, context.params.runId!)
    relativePath(context.params.nodeId!)
    await nodeDetail(context.stores, context.params.runId!, context.params.nodeId!)
    return handler(context)
  }
  add('GET', `${node}/changes`, checked(({ stores, params }) => nodeChanges(stores, params.runId!, params.nodeId!)))
  add('GET', `${node}/diff`, checked(({ stores, params, url }) => nodeDiff(stores, params.runId!, params.nodeId!, url.searchParams.has('path') ? artifactPath(url.searchParams.get('path')) : undefined)))
  add('POST', `${node}/guided-review`, checked(async ({ stores, params, request }) => {
    const input = await body(request).catch(() => ({} as Record<string, unknown>))
    return generateGuidedReview(stores, params.runId!, params.nodeId!, { force: input.force === true })
  }))
  add('POST', `${node}/rewind/preview`, checked(({ stores, params }) => previewRewind(stores, params.runId!, params.nodeId!)))
  add('POST', `${node}/rewind`, checked(async ({ stores, params, request }) => {
    const input = await body(request)
    return rewind(stores, params.runId!, params.nodeId!, { token: text(input.token, 'token'), reason: text(input.reason, 'reason') }, actor(request, stores))
  }))
}
