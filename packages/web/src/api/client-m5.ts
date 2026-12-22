import { ApiRequestError, qs } from './client'
import {
  RevisionConflictError,
  RewindConflictError,
  type M5Source,
  type NodeSessionStreamEvent,
  type NodeTerminalConnection,
  type NodeTerminalStreamEvent,
} from './source-m5'

interface Http {
  req: <T>(method: string, path: string, body?: unknown) => Promise<T>
  get: <T>(path: string) => Promise<T>
  url: (path: string) => string
  userHeader: () => Record<string, string>
  subscribe: <T>(path: string, on: (event: T) => void) => () => void
}

const enc = encodeURIComponent
const NODE = (runId: string, nodeId: string) => `/runs/${enc(runId)}/nodes/${enc(nodeId)}`
const DEFECT = (id: string, defectId: string) => `/requirements/${enc(id)}/defects/${enc(defectId)}`

/** 409 换成调用方能认的错误类型；其它错误原样抛出。 */
function on409<T>(p: Promise<T>, err: (message: string) => Error): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof ApiRequestError && e.status === 409) throw err(e.message)
    throw e
  })
}

function toWebSocketUrl(httpPath: string): string | null {
  if (typeof location === 'undefined' || typeof WebSocket === 'undefined') return null
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  if (httpPath.startsWith('http://') || httpPath.startsWith('https://')) {
    return httpPath.replace(/^http/, 'ws')
  }
  return `${proto}//${location.host}${httpPath.startsWith('/') ? httpPath : `/${httpPath}`}`
}

/** M5 接口的 HTTP 实现（docs/design/21、26）。 */
export function createM5Http({ req, get, url, userHeader, subscribe }: Http): M5Source {
  const postInput = (runId: string, nodeId: string, body: { paneId?: string; data: string; promptChoice?: string }) =>
    req<{ ok: true }>('POST', `${NODE(runId, nodeId)}/session/terminal/input`, body)
  const postResize = (runId: string, nodeId: string, body: { paneId?: string; cols: number; rows: number }) =>
    req<{ cols: number; rows: number }>('POST', `${NODE(runId, nodeId)}/session/terminal/resize`, body)

  return {
    runSessions: (runId) => get(`/runs/${enc(runId)}/sessions`),
    nodeSession: (runId, nodeId) => get(`${NODE(runId, nodeId)}/session`),
    postNodeSession: (runId, nodeId, token, input) => req('POST', `${NODE(runId, nodeId)}/session`, { token, ...input }),
    nodeSessionThread: (runId, nodeId) => get(`${NODE(runId, nodeId)}/session/thread`),
    postNodeFollowup: (runId, nodeId, body) => req('POST', `${NODE(runId, nodeId)}/session/followup`, body),
    nodeFollowupImageHref: (runId, nodeId, turnId, imageId) => {
      const user = userHeader()['x-meshonal-user']
      return `${url(`${NODE(runId, nodeId)}/session/followup/${enc(turnId)}/images/${enc(imageId)}`)}${qs({ user })}`
    },
    stopNodeFollowup: (runId, nodeId, turnId) => req('POST', `${NODE(runId, nodeId)}/session/followup/${enc(turnId)}/stop`, {}),
    subscribeNodeSession: (runId, nodeId, onEvent) => subscribe<NodeSessionStreamEvent>(`${NODE(runId, nodeId)}/session/stream`, onEvent),
    nodeTerminal: (runId, nodeId) => get(`${NODE(runId, nodeId)}/session/terminal`),
    startNodeTerminal: (runId, nodeId, body = {}) => req('POST', `${NODE(runId, nodeId)}/session/terminal/start`, body),
    writeNodeTerminal: postInput,
    resizeNodeTerminal: postResize,
    closeNodeTerminal: (runId, nodeId, paneId) => req('POST', `${NODE(runId, nodeId)}/session/terminal/close`, paneId ? { paneId } : {}),
    connectNodeTerminal(runId, nodeId, paneId, onEvent, onStatus): NodeTerminalConnection {
      let disposed = false
      let ws: WebSocket | null = null
      let wsOpened = false
      let stopSse: (() => void) | null = null

      const startSseFallback = () => {
        if (disposed || stopSse) return
        onStatus?.('sse')
        stopSse = subscribe<NodeTerminalStreamEvent>(`${NODE(runId, nodeId)}/session/terminal/stream${qs({ paneId })}`, onEvent)
      }

      const user = userHeader()['x-meshonal-user']
      const wsUrl = toWebSocketUrl(`${url(`${NODE(runId, nodeId)}/session/terminal/ws`)}${qs({ paneId, user })}`)
      if (wsUrl) {
        try {
          const sock = new WebSocket(wsUrl)
          ws = sock
          sock.onopen = () => {
            if (disposed) { sock.close(); return }
            wsOpened = true
            onStatus?.('ws')
          }
          sock.onmessage = (ev) => {
            if (disposed || typeof ev.data !== 'string') return
            try {
              const parsed = JSON.parse(ev.data) as NodeTerminalStreamEvent | { type: 'pong' }
              if (parsed.type !== 'pong') onEvent(parsed)
            } catch { /* 忽略非 JSON 帧 */ }
          }
          sock.onerror = () => {
            if (!wsOpened && !disposed) {
              try { sock.close() } catch { /* 忽略 */ }
              ws = null
              startSseFallback()
            }
          }
          sock.onclose = () => {
            if (disposed) return
            if (!wsOpened) startSseFallback()
            else onStatus?.('closed')
          }
        } catch {
          startSseFallback()
        }
      } else {
        startSseFallback()
      }

      return {
        sendInput(data: string, promptChoice?: string) {
          if (disposed) return
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'input', data, ...(promptChoice ? { promptChoice } : {}) }))
          } else {
            void postInput(runId, nodeId, { paneId, data, ...(promptChoice ? { promptChoice } : {}) }).catch(() => {})
          }
        },
        resize(cols: number, rows: number) {
          if (disposed) return
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'resize', cols, rows }))
          } else {
            void postResize(runId, nodeId, { paneId, cols, rows }).catch(() => {})
          }
        },
        close() {
          if (disposed) return
          disposed = true
          if (stopSse) { stopSse(); stopSse = null }
          if (ws) {
            try { ws.close(1000, 'client detach') } catch { /* 忽略 */ }
            ws = null
          }
          onStatus?.('closed')
        },
      }
    },
    timeline: (runId) => get(`/runs/${enc(runId)}/timeline`),
    runTrace: (runId) => get(`/runs/${enc(runId)}/trace`),
    runTraceAI: async (runId, nodeId) => {
      const res = await get<import('@meshonal/core').AiTraceProjection | import('@meshonal/core').RunExecutionTrace>(`/runs/${enc(runId)}/trace${qs({ format: 'ai', nodeId })}`)
      if (res && 'schema' in res && res.schema === 'meshonal.ai-trace.v1') return res
      const { projectTraceForAI } = await import('@meshonal/core/ai-trace')
      return projectTraceForAI(res as import('@meshonal/core').RunExecutionTrace, { nodeId })
    },
    runTraceOtel: async (runId) => {
      const res = await get<{ traceId: string; spans: import('@meshonal/core').OtelSpanRecord[] } | import('@meshonal/core').RunExecutionTrace>(`/runs/${enc(runId)}/trace?format=otel`)
      if (res && 'spans' in res && Array.isArray(res.spans)) return res
      const trace = res as import('@meshonal/core').RunExecutionTrace
      const toNano = (iso?: string) => `${Math.max(0, Math.trunc(iso ? Date.parse(iso) : 0))}000000`
      return {
        traceId: `wf:${trace.runId}`,
        spans: trace.nodes.flatMap((n) => [
          {
            traceId: `wf:${trace.runId}`,
            spanId: `node:${n.nodeId}`,
            name: `${n.nodeId} (${n.title})`,
            kind: 'node' as const,
            startTimeUnixNano: toNano(n.startedAt ?? trace.startedAt),
            endTimeUnixNano: toNano(n.endedAt ?? trace.endedAt),
            status: { code: n.status === 'failed' || n.status === 'blocked' ? 'ERROR' as const : n.status === 'succeeded' ? 'OK' as const : 'UNSET' as const, ...(n.error ? { message: n.error } : {}) },
            attributes: { 'meshonal.node_id': n.nodeId, 'meshonal.kind': n.kind },
          },
          ...n.attempts.flatMap((a) => a.invocations.flatMap((inv) => [
            {
              traceId: `wf:${trace.runId}`,
              spanId: `inv:${inv.id}`,
              parentSpanId: `node:${n.nodeId}`,
              name: `${inv.role}@${inv.harness}`,
              kind: 'llm' as const,
              startTimeUnixNano: toNano(inv.startedAt),
              endTimeUnixNano: toNano(inv.endedAt ?? inv.startedAt),
              status: { code: inv.outcome === 'ok' ? 'OK' as const : inv.outcome === 'error' ? 'ERROR' as const : 'UNSET' as const, ...(inv.error ? { message: inv.error } : {}) },
              attributes: { 'meshonal.node_id': n.nodeId, 'gen_ai.request.model': inv.model },
            },
            ...inv.toolSpans.map((t, i) => ({
              traceId: `wf:${trace.runId}`,
              spanId: `tool:${inv.id}:${t.callId ?? i}`,
              parentSpanId: `inv:${inv.id}`,
              name: t.tool,
              kind: 'tool' as const,
              startTimeUnixNano: toNano(t.startedAt),
              endTimeUnixNano: toNano(t.endedAt ?? t.startedAt),
              status: { code: t.ok === true ? 'OK' as const : t.ok === false ? 'ERROR' as const : 'UNSET' as const },
              attributes: { 'meshonal.node_id': n.nodeId, 'meshonal.tool.name': t.tool, 'meshonal.event.seq_start': t.seqStart },
            })),
          ])),
        ]),
      }
    },
    nodeChanges: (runId, nodeId) => get(`${NODE(runId, nodeId)}/changes`),
    runDelivery: (runId) => get(`/runs/${enc(runId)}/delivery`),
    runReceipt: (runId) => get(`/runs/${enc(runId)}/receipt`),
    nodeDiff: (runId, nodeId, path) => get(`${NODE(runId, nodeId)}/diff${qs({ path })}`),
    guidedReview: (runId, nodeId, opts) => req('POST', `${NODE(runId, nodeId)}/guided-review`, opts ?? {}),
    rewindPreview: (runId, nodeId) => req('POST', `${NODE(runId, nodeId)}/rewind/preview`),
    rewind: (runId, nodeId, body) => on409(req('POST', `${NODE(runId, nodeId)}/rewind`, body), (m) => new RewindConflictError(m)),
    resendDelegation: (messageId, reason) => req('POST', `/steward/delegations/${enc(messageId)}/resend`, { reason }),
    resendRoomTask: (id, messageId, reason) => req('POST', `/requirements/${enc(id)}/room/tasks/${enc(messageId)}/resend`, { reason }),

    snapshot: (runId, checkpointId) => get(`/runs/${enc(runId)}/snapshots/${enc(checkpointId)}`),
    snapshotFile: (runId, checkpointId, path) => get(`/runs/${enc(runId)}/snapshots/${enc(checkpointId)}/file${qs({ path })}`),
    observations: (id, opts = {}) => get(`/requirements/${enc(id)}/observations${qs({ source: opts.source, run: opts.run })}`),
    updateDefect: (id, defectId, body) => on409(req('PATCH', DEFECT(id, defectId), body), (m) => new RevisionConflictError(m)),
    mergeSuggestions: (id) => get(`/requirements/${enc(id)}/defects/merge-suggestions`),
    decideMerge: (id, sid, body) => req('POST', `/requirements/${enc(id)}/defects/merge-suggestions/${enc(sid)}`, body),
    decideMiss: (id, defectId, checkpointId, body) => req('POST', `${DEFECT(id, defectId)}/checkpoints/${enc(checkpointId)}`, body),
    createEvalSample: (body) => req('POST', '/eval/samples', body),
    retireEvalSample: (caseId, reason) => req('POST', `/eval/samples/${enc(caseId)}/retire`, { reason }),
    qualityStatus: () => get('/quality/status'),
    syncQuality: (body) => req('POST', '/quality/sync', body),
    repairQuality: (reason) => req('POST', '/quality/repair', { reason }),
    rsiReport: () => get('/rsi/report'),
    runRsiAction: (kind) => req('POST', '/rsi/actions', { kind }),
  }
}
