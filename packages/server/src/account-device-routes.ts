import type { IncomingMessage } from 'node:http'
import type { UserDeviceCreateRequest } from '@meshonal/core'
import type { AccountDevices } from './account-devices.js'
import { body, HttpError } from './http.js'
import { teamId } from './team-hub.js'
import { STREAMING, type Handler } from './routes.js'

/**
 * 我的设备（docs/design/46 §5）：账号级，只按当前登录的人读写，不经过任何空间的成员表。
 * owner 解析出的身份和个人管家用的是同一个，所以设备会话和设备列表永远对得上。
 */
export function accountDeviceRoutes(add: (method: string, path: string, handler: Handler) => void, devices: AccountDevices, owner: (request: IncomingMessage) => string): void {
  const path = '/api/me/devices'
  const computer = (input: Record<string, unknown>): UserDeviceCreateRequest => ({
    displayName: typeof input.displayName === 'string' ? input.displayName : '',
    platform: input.platform === 'linux' ? 'linux' : input.platform === 'mac' ? 'mac' : (() => { throw new HttpError(400, 'Link 仅支持 Mac 和 Linux') })(),
  })
  add('GET', path, async ({ request, response }) => {
    response.setHeader('cache-control', 'private, no-store')
    return devices.list(owner(request))
  })
  add('POST', path, async ({ request, response }) => {
    response.setHeader('cache-control', 'no-store')
    return devices.create(owner(request), computer(await body(request, false, 4096)))
  })
  add('POST', `${path}/:id/pair`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'no-store')
    return devices.pair(owner(request), teamId(params.id!))
  })
  add('PATCH', `${path}/:id`, async ({ request, response, params }) => {
    response.setHeader('cache-control', 'private, no-store')
    return devices.rename(owner(request), teamId(params.id!), computer(await body(request, false, 4096)))
  })
  add('DELETE', `${path}/:id`, async ({ request, response, params }) => {
    await devices.remove(owner(request), teamId(params.id!))
    response.writeHead(204).end()
    return STREAMING
  })
}
