import { AGENT_SETUP } from '@meshonal/core'
import { body, HttpError, text } from './http.js'
import type { Handler, RequestContext } from './routes.js'
import { teamId, teamPresence, type TeamHubScope } from './team-hub.js'
import { enqueueDeviceSetup, getDeviceSetupTask } from './team-setup.js'

export interface SetupTarget {
  hub: TeamHubScope
  /** 空间的共享设备要写原因、进审计；自己账号下的设备没有这一项。 */
  audit?(reason: string, detail: object): Promise<void>
}

/** 核对权限并给出设备所在的队列；harness 有值时还要核对能不能动这个 Agent，view 表示只看任务进度。 */
export type OpenSetup = (context: RequestContext, nodeId: string, need: { harness?: string; view?: boolean }) => Promise<SetupTarget>

/**
 * 在设备上装 Agent、登录、下发密钥、重新探测（docs/design/42 §6）。
 * 空间的共享设备和「我的设备」走同一套，差别只在谁能操作、要不要记审计。
 */
export function deviceSetupRoutes(add: (method: string, path: string, handler: Handler) => void, path: string, open: OpenSetup): void {
  const setup = (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    return { nodeId: teamId(context.params.nodeId!), harness: teamId(context.params.harness!) }
  }
  const operate = async (context: RequestContext, nodeId: string, harness?: string) => {
    const target = await open(context, nodeId, { harness })
    if (!(await teamPresence(target.hub)).get(nodeId)?.online) throw new HttpError(409, '设备当前离线，请待设备上线后再操作')
    return target
  }
  const recipe = (harness: string) => Object.hasOwn(AGENT_SETUP, harness) ? AGENT_SETUP[harness] : undefined

  add('POST', `${path}/:nodeId/agents/:harness/install`, async context => {
    const { nodeId, harness } = setup(context)
    const { hub, audit } = await operate(context, nodeId, harness)
    if (!recipe(harness)) throw new HttpError(404, `${harness} 没有内置安装配方`)
    const input = await body(context.request, true, 4096)
    await audit?.(text(input.reason, 'reason（安装原因）'), { action: 'device-install-agent', nodeId, harness })
    return enqueueDeviceSetup(hub, { nodeId, kind: 'install', agent: harness })
  })

  for (const method of ['PUT', 'DELETE'] as const) {
    add(method, `${path}/:nodeId/agents/:harness/keys/:env`, async context => {
      const { nodeId, harness } = setup(context)
      const env = context.params.env!
      const { hub, audit } = await operate(context, nodeId, harness)
      if (!recipe(harness)?.keys?.some(key => key.env === env)) throw new HttpError(404, `${harness} 不接受密钥 ${env}`)
      const input = await body(context.request, true, 8192)
      const value = method === 'PUT' ? text(input.value, 'value') : undefined
      // 审计只记操作和变量名，绝不记密钥明文
      await audit?.(text(input.reason, 'reason（修改原因）'), { action: method === 'PUT' ? 'device-set-key' : 'device-delete-key', nodeId, harness, env })
      return enqueueDeviceSetup(hub, {
        nodeId, kind: method === 'PUT' ? 'set-key' : 'delete-key', agent: harness, env, ...(value !== undefined ? { value } : {}),
      })
    })
  }

  add('POST', `${path}/:nodeId/agents/:harness/login`, async context => {
    const { nodeId, harness } = setup(context)
    const { hub, audit } = await operate(context, nodeId, harness)
    if (!recipe(harness)?.login) throw new HttpError(404, `${harness} 没有内置登录流程`)
    const input = await body(context.request, true, 4096)
    await audit?.(text(input.reason, 'reason（登录原因）'), { action: 'device-login-agent', nodeId, harness })
    return enqueueDeviceSetup(hub, { nodeId, kind: 'login', agent: harness })
  })

  add('POST', `${path}/:nodeId/agents/:harness/probe`, async context => {
    const { nodeId, harness } = setup(context)
    const { hub } = await operate(context, nodeId)
    const input = await body(context.request, false, 4096)
    return enqueueDeviceSetup(hub, { nodeId, kind: input.listModels === true ? 'list-models' : 'probe', agent: harness })
  })

  add('GET', `${path}/:nodeId/setup-tasks/:taskId`, async context => {
    context.response.setHeader('cache-control', 'private, no-store')
    const nodeId = teamId(context.params.nodeId!)
    const { hub } = await open(context, nodeId, { view: true })
    const task = getDeviceSetupTask(hub, nodeId, teamId(context.params.taskId!))
    if (!task) throw new HttpError(404, '配置任务不存在（Hub 重启后记录会清空）')
    return task
  })
}
