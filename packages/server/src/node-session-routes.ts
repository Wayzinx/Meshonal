import { nodeSession, NodeSessionConflict, type NodeFollowupMode, type NodeSessionInput, type NodeSessionMode } from '@meshonal/core'
import { actor, body, HttpError, relativePath, requires, text } from './http.js'
import { getNodeSessionThread, listRunAgentSessions, startNodeFollowup, stopNodeFollowup, streamNodeSession, type RuntimeResolver } from './node-followup-runtime.js'
import { run } from './read-model.js'
import { STREAMING, type Handler, type RequestContext } from './routes.js'

export interface NodeSessionRouteOptions {
  resolveRuntime?: RuntimeResolver
  connections?: Set<() => void>
}

export function nodeSessionRoutes(
  add: (method: string, path: string, handler: Handler) => void,
  options: NodeSessionRouteOptions = {},
) {
  const path = '/api/runs/:runId/nodes/:nodeId/session'
  const session = async ({ stores, params }: RequestContext) => {
    const state = await run(stores, params.runId!), nodeId = relativePath(params.nodeId)
    if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
    return nodeSession(stores, state.runId, nodeId)
  }

  // 列出一次运行中所有 Agent / 评审 / 判决节点的会话摘要
  add('GET', '/api/runs/:runId/sessions', ({ stores, params }) => listRunAgentSessions(stores, params.runId!))

  // 运行中回合边界 / 实时打断通道（向后兼容 45 号设计）
  add('GET', path, async ctx => (await session(ctx)).view())
  add('POST', path, requires('member', '向节点执行者发送消息', async ctx => {
    const by = actor(ctx.request, ctx.stores)
    if (by.type !== 'human') throw new HttpError(403, '仅支持人工介入')
    const raw = await body(ctx.request, false, 32 * 1024)
    const token = text(raw.token, 'token')
    let input: NodeSessionInput
    if (raw.release === true && raw.text === undefined) input = { release: true }
    else {
      const message = text(raw.text, '纠偏消息').trim()
      const mode = raw.mode === undefined ? undefined : raw.mode === 'queue' || raw.mode === 'steer' ? raw.mode as NodeSessionMode : null
      if (message.length > 4000 || raw.release !== undefined || typeof raw.waitForReply !== 'boolean' || mode === null) {
        throw new HttpError(400, '请提供不超过 4000 字的纠偏消息，并选择回复后是否等待。')
      }
      input = { text: message, waitForReply: raw.waitForReply, ...(mode ? { mode } : {}) }
    }
    try { return await (await session(ctx)).post(token, input, by) } catch (error) {
      if (error instanceof NodeSessionConflict) throw new HttpError(409, error.message)
      throw error
    }
  }))

  // 节点完整会话视图（含运行中状态、续聊历史、原生 resume 能力与终端接管命令）
  add('GET', `${path}/thread`, ({ stores, params }) =>
    getNodeSessionThread(stores, params.runId!, relativePath(params.nodeId), options.resolveRuntime))

  // 节点结束后的派生续聊（流式执行，不改动原运行审计链）
  add('POST', `${path}/followup`, requires('member', '与节点执行者继续对话', async ctx => {
    const by = actor(ctx.request, ctx.stores)
    if (by.type !== 'human') throw new HttpError(403, '仅支持人工发送续聊消息')
    const raw = await body(ctx.request, false, 64 * 1024)
    const message = text(raw.text, '消息').trim()
    if (!message || message.length > 8000) throw new HttpError(400, '消息须为 1–8000 字。')
    const mode: NodeFollowupMode = raw.mode === undefined ? 'readonly'
      : raw.mode === 'readonly' || raw.mode === 'workspace' ? raw.mode
      : (() => { throw new HttpError(400, 'mode 仅支持 readonly 或 workspace') })()
    const freshSession = raw.freshSession === undefined ? false
      : typeof raw.freshSession === 'boolean' ? raw.freshSession
      : (() => { throw new HttpError(400, 'freshSession 必须是布尔值') })()
    return startNodeFollowup(ctx.stores, ctx.params.runId!, relativePath(ctx.params.nodeId), { text: message, mode, freshSession }, by, options.resolveRuntime)
  }))

  // 停止进行中的续聊回合
  add('POST', `${path}/followup/:turnId/stop`, requires('member', '停止节点续聊回复', async ctx => {
    const state = await run(ctx.stores, ctx.params.runId!)
    const nodeId = relativePath(ctx.params.nodeId)
    if (!Object.hasOwn(state.nodes, nodeId)) throw new HttpError(404, '节点不存在')
    return stopNodeFollowup(ctx.stores, state.runId, nodeId, ctx.params.turnId!)
  }))

  // 续聊 SSE 实时流
  add('GET', `${path}/stream`, async ({ stores, params, response }) => {
    await streamNodeSession(stores, params.runId!, relativePath(params.nodeId), response, options.connections ?? new Set(), options.resolveRuntime)
    return STREAMING
  })
}
