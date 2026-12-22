import type { IncomingMessage } from 'node:http'
import type {
  ProjectStores,
  UserDeviceCreateLocalRequest,
  UserDeviceCreateRequest,
  UserDeviceCreateSshRequest,
  UserDeviceGrantRequest,
  UserDeviceHostInfo,
  UserDevicePatchRequest,
} from '@meshonal/core'
import type { AccountDevices, LocalDeviceDefaults } from './account-devices.js'
import { deviceSetupRoutes } from './device-setup-routes.js'
import { body, HttpError, text } from './http.js'
import { teamId } from './team-hub.js'
import { STREAMING, type Handler } from './routes.js'
import { auditSpace } from './space.js'

/**
 * 我的设备（docs/design/46 §5）：账号级，只按当前登录的人读写，不经过任何空间的成员表。
 * owner 解析出的身份和个人管家用的是同一个，所以设备会话和设备列表永远对得上。
 */
export function accountDeviceRoutes(
  add: (method: string, path: string, handler: Handler) => void,
  devices: AccountDevices,
  owner: (request: IncomingMessage) => string,
  hostInfo: (request: IncomingMessage) => Promise<UserDeviceHostInfo>,
  localDefaults: () => LocalDeviceDefaults | undefined,
  spaceStores: (id: string) => Promise<ProjectStores | undefined>,
): void {
  const path = '/api/me/devices'
  const computer = (input: Record<string, unknown>): UserDeviceCreateRequest => ({
    displayName: typeof input.displayName === 'string' ? input.displayName : '',
    platform: input.platform === 'linux' ? 'linux' : input.platform === 'mac' ? 'mac' : (() => { throw new HttpError(400, 'Link 仅支持 Mac 和 Linux') })(),
  })
  const requireHostAccess = async (request: IncomingMessage) => {
    const info = await hostInfo(request)
    if (!info.canUseHost) throw new HttpError(403, '仅本机模式或 Hub 管理员可使用宿主机直连与本机 SSH 托管')
    return info
  }

  add('GET', `${path}/host`, async ({ request, response }) => {
    response.setHeader('cache-control', 'private, no-store')
    return hostInfo(request)
  })
  add('GET', path, async ({ request, response }) => {
    response.setHeader('cache-control', 'private, no-store')
    return devices.list(owner(request))
  })
  add('POST', path, async ({ request, response }) => {
    response.setHeader('cache-control', 'no-store')
    return devices.create(owner(request), computer(await body(request, false, 4096)))
  })
  add('POST', `${path}/local`, async ({ request, response }) => {
    response.setHeader('cache-control', 'no-store')
    await requireHostAccess(request)
    const defaults = localDefaults()
    if (!defaults) throw new HttpError(400, '当前 Hub 宿主机平台暂不支持本机直连')
    const input = await body(request, true, 8192) as UserDeviceCreateLocalRequest
    return devices.createLocal(owner(request), input, defaults)
  })
  add('POST', `${path}/ssh`, async ({ request, response }) => {
    response.setHeader('cache-control', 'no-store')
    await requireHostAccess(request)
    const input = await body(request, false, 4096) as unknown as UserDeviceCreateSshRequest
    return devices.createSsh(owner(request), input)
  })
  add('POST', `${path}/:id/directories/browse`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'private, no-store')
    await requireHostAccess(request)
    const input = await body(request, false, 8192)
    return devices.browseDirectory(owner(request), teamId(params.id!), input.path)
  })
  add('POST', `${path}/:id/directories`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'private, no-store')
    await requireHostAccess(request)
    const input = await body(request, false, 8192)
    return devices.addDirectory(owner(request), teamId(params.id!), input.path, text(input.id, 'id'))
  })
  add('POST', `${path}/:id/pair`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'no-store')
    return devices.pair(owner(request), teamId(params.id!))
  })
  add('POST', `${path}/:id/reconnect`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'no-store')
    await requireHostAccess(request)
    return devices.reconnect(owner(request), teamId(params.id!))
  })
  add('PATCH', `${path}/:id`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'private, no-store')
    const input = await body(request, false, 8192)
    if (input.local !== undefined) {
      await requireHostAccess(request)
      return devices.update(owner(request), teamId(params.id!), input as unknown as UserDevicePatchRequest)
    }
    return devices.rename(owner(request), teamId(params.id!), computer(input))
  })
  // 登录跟着机器走：在这台设备上装一次、登录一次，自己用和借给哪些空间都是同一份
  deviceSetupRoutes(add, path, async ({ request }, nodeId) => ({ hub: await devices.ownHub(owner(request), nodeId) }))
  // 借给空间（docs/design/43 第二阶段）：改动写进那个空间的审计日志，不记目录路径
  const auditGrant = async (by: string, target: string, reason: string, detail: object) => {
    const stores = await spaceStores(target)
    if (stores) await auditSpace(stores, { type: 'human', id: by }, reason, JSON.stringify(detail))
  }
  add('PUT', `${path}/:id/grants/:spaceId`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'private, no-store')
    const by = owner(request)
    const nodeId = teamId(params.id!), target = teamId(params.spaceId!)
    const input = await body(request, false, 8192) as unknown as UserDeviceGrantRequest
    const device = await devices.lend(by, nodeId, target, input)
    await auditGrant(by, target, '借出个人设备', { action: 'lend-device', nodeId, scope: input.scope, agents: input.agents })
    return device
  })
  add('DELETE', `${path}/:id/grants/:spaceId`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'private, no-store')
    const by = owner(request)
    const nodeId = teamId(params.id!), target = teamId(params.spaceId!)
    await devices.takeBack(by, nodeId, target)
    await auditGrant(by, target, '收回个人设备', { action: 'take-back-device', nodeId })
    return devices.device(by, nodeId)
  })
  add('DELETE', `${path}/:id`, async ({ request, response, params }) => {
    await devices.remove(owner(request), teamId(params.id!))
    response.writeHead(204).end()
    return STREAMING
  })
}
