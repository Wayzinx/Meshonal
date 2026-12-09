import {
  nodeSession,
  NodeSessionConflict,
  type NodeFollowupImageMediaType,
  type NodeFollowupImageUpload,
  type NodeFollowupMode,
  type NodeSessionInput,
  type NodeSessionMode,
} from '@meshonal/core'
import { actor, body, HttpError, relativePath, requires, text } from './http.js'
import {
  getNodeSessionThread,
  listRunAgentSessions,
  MAX_FOLLOWUP_IMAGES,
  readNodeFollowupImage,
  startNodeFollowup,
  stopNodeFollowup,
  streamNodeSession,
  type RuntimeResolver,
} from './node-followup-runtime.js'
import {
  closeNodeTerminal,
  getNodeTerminal,
  resizeNodeTerminal,
  startNodeTerminal,
  streamNodeTerminal,
  writeNodeTerminal,
  type NodeTerminalMode,
} from './node-terminal-runtime.js'
import { run } from './read-model.js'
import { STREAMING, type Handler, type RequestContext } from './routes.js'

const ALLOWED_IMAGE_TYPES = new Set<NodeFollowupImageMediaType>(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function parseFollowupImages(raw: unknown): NodeFollowupImageUpload[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new HttpError(400, 'images 必须是数组')
  if (raw.length > MAX_FOLLOWUP_IMAGES) throw new HttpError(400, `单次最多发送 ${MAX_FOLLOWUP_IMAGES} 张图片`)
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, `第 ${idx + 1} 张图片格式不合法`)
    const obj = item as Record<string, unknown>
    const mediaType = typeof obj.mediaType === 'string' ? obj.mediaType as NodeFollowupImageMediaType : null
    if (!mediaType || !ALLOWED_IMAGE_TYPES.has(mediaType)) throw new HttpError(400, '仅支持 PNG、JPEG、WebP 或 GIF 图片')
    const dataBase64 = typeof obj.dataBase64 === 'string' ? obj.dataBase64 : ''
    if (!dataBase64.trim()) throw new HttpError(400, `第 ${idx + 1} 张图片内容为空`)
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : `image-${idx + 1}`
    return { name, mediaType, dataBase64 }
  })
}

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

  // 节点结束后的派生续聊（支持文字与图片附件，流式执行，不改动原运行审计链）
  add('POST', `${path}/followup`, requires('member', '与节点执行者继续对话', async ctx => {
    const by = actor(ctx.request, ctx.stores)
    if (by.type !== 'human') throw new HttpError(403, '仅支持人工发送续聊消息')
    // 最多 4 张 × 6 MB 图片经 base64 编码后约 32 MB，限制为 36 MB
    const raw = await body(ctx.request, false, 36 * 1024 * 1024)
    const images = parseFollowupImages(raw.images)
    const message = raw.text === undefined ? '' : text(raw.text, '消息', true).trim()
    if ((!message && !images?.length) || message.length > 8000) {
      throw new HttpError(400, '请输入 1–8000 字的消息，或附带至少一张图片。')
    }
    const mode: NodeFollowupMode = raw.mode === undefined ? 'readonly'
      : raw.mode === 'readonly' || raw.mode === 'workspace' ? raw.mode
      : (() => { throw new HttpError(400, 'mode 仅支持 readonly 或 workspace') })()
    const freshSession = raw.freshSession === undefined ? false
      : typeof raw.freshSession === 'boolean' ? raw.freshSession
      : (() => { throw new HttpError(400, 'freshSession 必须是布尔值') })()
    return startNodeFollowup(
      ctx.stores,
      ctx.params.runId!,
      relativePath(ctx.params.nodeId),
      { text: message, mode, freshSession, images },
      by,
      options.resolveRuntime,
    )
  }))

  // 读取续聊中用户发送的图片附件
  add('GET', `${path}/followup/:turnId/images/:imageId`, async ({ stores, params, response }) => {
    const img = await readNodeFollowupImage(stores, params.runId!, relativePath(params.nodeId), params.turnId!, params.imageId!)
    response.writeHead(200, {
      'content-type': img.mediaType,
      'content-length': String(img.bytes.length),
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    })
    response.end(img.bytes)
    return STREAMING
  })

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

  // 节点交互式 Web Terminal（PTY）管理与 SSE 回退流（主通道为 /terminal/ws WebSocket）
  add('GET', `${path}/terminal`, ({ stores, params }) =>
    getNodeTerminal(stores, params.runId!, relativePath(params.nodeId)))

  add('POST', `${path}/terminal/start`, requires('member', '打开节点交互终端', async ctx => {
    const by = actor(ctx.request, ctx.stores)
    if (by.type !== 'human') throw new HttpError(403, '仅支持人工打开交互终端')
    const raw = await body(ctx.request, true, 16 * 1024)
    const mode: NodeTerminalMode = raw.mode === undefined ? 'shell'
      : raw.mode === 'shell' || raw.mode === 'resume' ? raw.mode
      : (() => { throw new HttpError(400, 'mode 仅支持 shell 或 resume') })()
    const cols = raw.cols === undefined ? undefined : typeof raw.cols === 'number' ? raw.cols : (() => { throw new HttpError(400, 'cols 必须是数字') })()
    const rows = raw.rows === undefined ? undefined : typeof raw.rows === 'number' ? raw.rows : (() => { throw new HttpError(400, 'rows 必须是数字') })()
    const restart = raw.restart === true
    return startNodeTerminal(ctx.stores, ctx.params.runId!, relativePath(ctx.params.nodeId), { mode, cols, rows, restart }, by)
  }))

  add('POST', `${path}/terminal/input`, requires('member', '向节点交互终端发送按键', async ctx => {
    const by = actor(ctx.request, ctx.stores)
    if (by.type !== 'human') throw new HttpError(403, '仅支持人工操作交互终端')
    const raw = await body(ctx.request, false, 64 * 1024)
    if (typeof raw.data !== 'string' || raw.data.length === 0 || raw.data.length > 32_768) {
      throw new HttpError(400, '终端输入内容不合法')
    }
    const paneId = typeof raw.paneId === 'string' && raw.paneId.trim() ? raw.paneId.trim() : undefined
    const promptChoice = typeof raw.promptChoice === 'string' && raw.promptChoice.trim() ? raw.promptChoice.trim() : undefined
    return writeNodeTerminal(ctx.stores, ctx.params.runId!, relativePath(ctx.params.nodeId), { paneId, data: raw.data, promptChoice }, by)
  }))

  add('POST', `${path}/terminal/resize`, requires('member', '调整节点交互终端尺寸', async ctx => {
    const raw = await body(ctx.request, false, 8 * 1024)
    if (typeof raw.cols !== 'number' || typeof raw.rows !== 'number') throw new HttpError(400, 'cols 与 rows 必须是数字')
    const paneId = typeof raw.paneId === 'string' && raw.paneId.trim() ? raw.paneId.trim() : undefined
    return resizeNodeTerminal(ctx.stores, ctx.params.runId!, relativePath(ctx.params.nodeId), { paneId, cols: raw.cols, rows: raw.rows })
  }))

  add('POST', `${path}/terminal/close`, requires('member', '关闭节点交互终端', async ctx => {
    const raw = await body(ctx.request, true, 8 * 1024)
    const paneId = typeof raw.paneId === 'string' && raw.paneId.trim() ? raw.paneId.trim() : undefined
    return closeNodeTerminal(ctx.stores, ctx.params.runId!, relativePath(ctx.params.nodeId), paneId)
  }))

  add('GET', `${path}/terminal/stream`, async ({ stores, params, url, response }) => {
    const paneId = url.searchParams.get('paneId') || undefined
    await streamNodeTerminal(stores, params.runId!, relativePath(params.nodeId), paneId, response, options.connections ?? new Set())
    return STREAMING
  })
}
