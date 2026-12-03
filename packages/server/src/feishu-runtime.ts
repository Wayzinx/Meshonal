import { join } from 'node:path'
import { openProject, type ProjectStores } from '@meshonal/core'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { FeishuBindings } from './feishu-bindings.js'
import { createFeishuSender, parseFeishuEventPayload, readFeishuCallback, type FeishuApp, type FeishuEvent } from './feishu-wire.js'
import { FeishuWsClient, type FeishuWsSocket, type FeishuWsStatus } from './feishu-ws.js'
import { handleFeishuEvent } from './feishu-actions.js'
import { FeishuQueue, type FeishuEnvelope } from './feishu-queue.js'
import { scanFeishuSpace } from './feishu-notifications.js'
import { HttpError, json } from './http.js'
import type { M3Callbacks } from './m3-routes.js'
import { requireServiceConnection } from './connection-policy.js'
import { spaceId } from './space.js'

export const feishuCallbackPath = '/api/feishu/events'

export function feishuAppFromEnv(env: NodeJS.ProcessEnv): FeishuApp | undefined {
  if (!env.MESHONAL_FEISHU_APP_ID) return
  const read = (name: string) => {
    const value = env['MESHONAL_FEISHU_' + name]?.trim()
    if (!value) throw new Error(`启用飞书机器人需要 MESHONAL_FEISHU_${name}`)
    return value
  }
  const rawMode = env.MESHONAL_FEISHU_MODE?.trim().toLowerCase()
  const mode: 'webhook' | 'ws' = rawMode === 'ws' ? 'ws' : rawMode === 'webhook' ? 'webhook' : env.MESHONAL_FEISHU_PUBLIC_URL?.trim() ? 'webhook' : 'ws'
  const rawRegion = env.MESHONAL_FEISHU_REGION?.trim().toLowerCase()
  const region: 'cn' | 'intl' = rawRegion === 'intl' || rawRegion === 'lark' ? 'intl' : 'cn'
  let publicBaseUrl: string | undefined
  if (env.MESHONAL_FEISHU_PUBLIC_URL?.trim()) {
    const url = new URL(env.MESHONAL_FEISHU_PUBLIC_URL.trim())
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('MESHONAL_FEISHU_PUBLIC_URL 应为团队 Web 入口的 HTTPS 源地址')
    }
    publicBaseUrl = url.origin
  } else if (mode === 'webhook') {
    throw new Error('飞书 webhook 模式需要 MESHONAL_FEISHU_PUBLIC_URL（内网零公网部署请改用 MESHONAL_FEISHU_MODE=ws）')
  }
  const feedbackChatIds = env.MESHONAL_FEISHU_FEEDBACK_CHATS?.split(',').map(item => item.trim()).filter(Boolean)
  return {
    appId: read('APP_ID'),
    appSecret: read('APP_SECRET'),
    mode,
    region,
    ...(mode === 'webhook' ? { encryptKey: read('ENCRYPT_KEY'), verificationToken: read('VERIFICATION_TOKEN') }
      : { encryptKey: env.MESHONAL_FEISHU_ENCRYPT_KEY?.trim() || undefined, verificationToken: env.MESHONAL_FEISHU_VERIFICATION_TOKEN?.trim() || undefined }),
    tenantKey: read('TENANT_KEY'),
    botOpenId: read('BOT_OPEN_ID'),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(feedbackChatIds?.length ? { feedbackChatIds } : {}),
  }
}

export function createFeishuRuntime(
  root: string,
  app: FeishuApp | undefined,
  spaces: () => ProjectStores[],
  options: M3Callbacks,
  fetcher?: typeof fetch,
  wsCreateSocket?: (url: string) => FeishuWsSocket,
) {
  const bindings = new FeishuBindings(root)
  const setup = { bindings, configured: !!app, mode: app?.mode ?? 'webhook' }
  if (!app) {
    return {
      ...setup,
      start: () => {},
      wsStatus: (): FeishuWsStatus => ({ state: 'idle' }),
      callback: async () => { throw new HttpError(404, '飞书机器人未启用') },
      scan: async () => {},
      close: async () => {},
    }
  }

  const feedbackSet = new Set(app.feedbackChatIds ?? [])
  const send = createFeishuSender(app, fetcher)
  const resolve = async (entry: FeishuEnvelope) => {
    const binding = await bindings.get(entry.spaceId)
    if (!binding || binding.revision !== entry.revision || binding.chatId !== entry.chatId) return
    const space = spaces().find(item => spaceId(item) === entry.spaceId)
    if (!space) return
    const stores = await openProject(space.projectDir)
    if (spaceId(stores) !== entry.spaceId) return
    if (entry.event) {
      const { openId } = entry.event
      if (!entry.memberId || !binding.members.some(m => m.openId === openId && m.memberId === entry.memberId)) return
      if (!stores.config.members?.some(m => m.id === entry.memberId && m.role !== 'viewer')) return
    }
    return stores
  }
  const queue = new FeishuQueue(join(root, 'queue'), {
    prepare: async entry => {
      const stores = await resolve(entry)
      if (!stores || !entry.event || !entry.memberId) return
      return handleFeishuEvent(stores, entry.memberId, entry.event, {
        bindingRevision: entry.revision,
        publicBaseUrl: app.publicBaseUrl,
        readOnlyFeedback: feedbackSet.has(entry.chatId),
        options,
        assertCurrentBinding: async () => { if (!await resolve(entry)) throw new HttpError(403, '当前飞书成员映射已失效') },
      })
    },
    deliver: async (entry, message, uuid) => {
      const stores = await resolve(entry)
      if (!stores) return
      await requireServiceConnection(stores, { id: 'feishu', kind: 'feishu', action: 'send_message', role: entry.memberId ? 'steward' : 'automation', responsibleUser: entry.memberId ?? 'automation', resource: entry.chatId }, app.appSecret)
      await send(entry.chatId, message, uuid)
    },
  })
  const receive = async (event: FeishuEvent) => {
    const target = await bindings.find(event.chatId)
    const member = target?.binding.members.find(item => item.openId === event.openId)
    if (!target || !member) return false
    const entry = { key: `event:${app.appId}:${event.id}`, chatId: event.chatId, spaceId: target.spaceId,
      memberId: member.memberId, revision: target.binding.revision, event }
    if (!await resolve(entry)) return false
    await queue.put(entry)
    queue.kick()
    return true
  }
  const wsClient = app.mode === 'ws'
    ? new FeishuWsClient(app, {
      fetcher,
      createSocket: wsCreateSocket,
      onPayload: async (payload) => {
        const event = parseFeishuEventPayload(payload, app, false)
        if (!event) return { code: 200 }
        const accepted = await receive(event)
        if (event.kind === 'action') {
          return {
            code: 200,
            data: {
              toast: accepted
                ? { type: 'info', content: '已收到，处理结果会发到本群' }
                : { type: 'warning', content: '请联系空间负责人检查群绑定和成员权限' },
            },
          }
        }
        return { code: 200 }
      },
      onError: error => { process.stderr.write(`飞书长连接异常：${error.message}\n`) },
    })
    : undefined

  return {
    ...setup,
    start: () => { wsClient?.start() },
    wsStatus: (): FeishuWsStatus => wsClient ? wsClient.status() : { state: 'idle' },
    callback: async (request: IncomingMessage, response: ServerResponse) => {
      if (request.method !== 'POST') throw new HttpError(405, '飞书回调使用 POST')
      const payload = await readFeishuCallback(request, app)
      if ('challenge' in payload) return json(response, { challenge: payload.challenge })
      if ('event' in payload) {
        const accepted = await receive(payload.event)
        if (payload.event.kind === 'action') {
          return json(response, { toast: accepted ? { type: 'info', content: '已收到，处理结果会发到本群' }
            : { type: 'warning', content: '请联系空间负责人检查群绑定和成员权限' } })
        }
      }
      json(response, {})
    },
    scan: async () => {
      queue.kick()
      const failures = []
      for (const stores of spaces()) {
        try {
          const binding = await bindings.get(spaceId(stores))
          if (binding) await scanFeishuSpace(stores, binding, app.publicBaseUrl, queue)
        } catch (error) { failures.push(error) }
      }
      queue.kick()
      if (failures.length) throw new AggregateError(failures, '部分空间飞书同步失败')
    },
    close: async () => {
      wsClient?.close()
      await queue.close()
    },
  }
}
