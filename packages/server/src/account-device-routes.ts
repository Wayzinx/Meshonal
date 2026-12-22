import type { IncomingMessage } from 'node:http'
import type {
  UserDeviceCreateLocalRequest,
  UserDeviceCreateRequest,
  UserDeviceCreateSshRequest,
  UserDeviceHostInfo,
  UserDevicePatchRequest,
} from '@meshonal/core'
import type { AccountDevices, LocalDeviceDefaults } from './account-devices.js'
import { body, HttpError, text } from './http.js'
import { teamId } from './team-hub.js'
import { STREAMING, type Handler } from './routes.js'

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
  add('DELETE', `${path}/:id`, async ({ request, response, params }) => {
    await devices.remove(owner(request), teamId(params.id!))
    response.writeHead(204).end()
    return STREAMING
  })
}
