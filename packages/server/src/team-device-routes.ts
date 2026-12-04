import { AGENT_SETUP, openProject } from '@meshonal/core'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { actor, body, HttpError, requestUser, requires, roleDenied, text } from './http.js'
import type { Handler, RequestContext } from './routes.js'
import { auditSpace, spaceId } from './space.js'
import {
  computerDetails,
  isLinkHarness,
  validateDeviceTags,
  validateSshConfig,
  type LinkHarness,
  type SshDeviceConfig,
  type TeamAdmissions,
} from './team-admissions.js'
import type { LinkBundleProvider } from './link-bundle.js'
import { forgetTeamDevice, requestAllTeamNodeUpdates, requestTeamNodeUpdate, teamId, teamPresence } from './team-hub.js'
import { enqueueDeviceSetup, getDeviceSetupTask, listDeviceSetupTasks } from './team-setup.js'
import type { SshDeviceManager } from './team-ssh.js'
import { storagePath, teamFileLock } from './team-storage.js'

const what = '管理团队设备'

function member({ request, stores }: RequestContext, owner = false): void {
  const id = requestUser(request)
  if (id && id !== 'web' && stores.config.members?.some(item => item.id === id && (!owner || item.role === 'owner'))) return
  if (owner) throw roleDenied(stores, { type: 'human', id: id ?? 'web' }, 'owner', what)
  throw new HttpError(403, '查看团队设备需要当前空间的成员身份')
}

function edit<T>(context: RequestContext, fn: (space: string) => Promise<T>): Promise<T> {
  const expected = spaceId(context.stores)
  return teamFileLock(storagePath(join(context.stores.projectDir, 'meshonal.config.json')), async () => {
    const fresh = await openProject(context.stores.projectDir)
    if (fresh.projectDir !== context.stores.projectDir || spaceId(fresh) !== expected) throw new HttpError(404, '空间不存在')
    member({ ...context, stores: fresh }, true)
    return fn(expected)
  })
}

export async function listSpaceDevices(
  stores: import('@meshonal/core').ProjectStores,
  admissions: TeamAdmissions,
  sshManager?: SshDeviceManager,
  linkBundle?: LinkBundleProvider,
) {
  const space = spaceId(stores)
  const [presence, links, hubAsset] = await Promise.all([
    teamPresence(stores),
    admissions.read(space),
    linkBundle?.(),
  ])
  const env = admissions.env.get(space)
  const devices = []
  function device(
    nodeId: string,
    harness: string,
    source: 'env' | 'link' | 'ssh',
    generation?: string,
    configured?: { displayName?: string; platform?: 'mac' | 'linux'; tags?: string[]; ssh?: SshDeviceConfig },
  ) {
    const node = presence.get(nodeId)
    const seen = node && node.generation === generation && (node.harness === harness || harness === 'auto' || node.harness === 'auto') ? node : undefined
    const mergedTags = [...new Set([...(configured?.tags ?? []), ...(seen?.tags ?? [])])]
    const platform = configured?.platform ?? seen?.platform
    const sshStatus = source === 'ssh' ? sshManager?.status(space, nodeId) : undefined
    const updateAvailable = Boolean(hubAsset && seen?.online && seen.linkVersion && seen.linkVersion !== hubAsset.buildId)
    const setupTasks = listDeviceSetupTasks(stores, nodeId)
    return {
      nodeId,
      harness,
      source,
      status: (seen?.online ? 'online' : 'offline') as 'online' | 'offline',
      ...(configured?.displayName !== undefined ? { displayName: configured.displayName } : {}),
      ...(platform !== undefined ? { platform } : {}),
      ...(mergedTags.length ? { tags: mergedTags } : {}),
      ...(configured?.ssh ? { ssh: configured.ssh } : {}),
      ...(sshStatus ? { sshState: seen?.online ? ('connected' as const) : sshStatus.state, ...(sshStatus.lastError && !seen?.online ? { sshError: sshStatus.lastError } : {}) } : {}),
      ...(seen ? { lastSeenAt: new Date(seen.seenAt).toISOString() } : {}),
      ...(seen?.online && seen.jobId ? { jobId: seen.jobId } : {}),
      ...(seen?.agents?.length ? { agents: seen.agents } : {}),
      ...(seen?.maxConcurrency !== undefined ? { maxConcurrency: seen.maxConcurrency } : {}),
      ...(seen?.online && seen.activeJobs?.length ? { activeJobs: seen.activeJobs } : {}),
      ...(seen?.workspaceModes?.length ? { workspaceModes: seen.workspaceModes } : {}),
      ...(seen?.linkVersion ? { linkVersion: seen.linkVersion } : {}),
      ...(seen?.canSelfUpdate !== undefined ? { canSelfUpdate: seen.canSelfUpdate } : {}),
      ...(updateAvailable ? { updateAvailable } : {}),
      ...(seen?.updateState && seen.updateState !== 'idle' ? { updateState: seen.updateState } : {}),
      ...(seen?.updateError ? { updateError: seen.updateError } : {}),
      ...(seen?.quota?.length ? { quota: seen.quota } : {}),
      ...(setupTasks.length ? { setupTasks } : {}),
    }
  }
  for (const entry of env?.values() ?? []) {
    devices.push(device(entry.nodeId, entry.harness, 'env', undefined, { displayName: entry.displayName, platform: entry.platform, tags: entry.tags }))
  }
  for (const entry of links?.values() ?? []) {
    if (env?.has(entry.nodeId)) continue
    const details = {
      ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
      ...(entry.platform !== undefined ? { platform: entry.platform } : {}),
      ...(entry.tags?.length ? { tags: entry.tags } : {}),
      ...('ssh' in entry && entry.ssh ? { ssh: entry.ssh } : {}),
    }
    if ('generation' in entry) {
      devices.push(device(entry.nodeId, entry.harness, entry.source === 'ssh' ? 'ssh' : 'link', entry.generation, details))
    } else if (entry.expiresAt > Date.now()) {
      devices.push({ ...details, nodeId: entry.nodeId, harness: entry.harness, source: 'link' as const, status: 'pending' as const, expiresAt: new Date(entry.expiresAt).toISOString() })
    }
  }
  return {
    spaceId: space,
    ...(hubAsset ? { hubLinkBuildId: hubAsset.buildId } : {}),
    devices: devices.sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
  }
}

export function teamDeviceRoutes(
  add: (method: string, path: string, handler: Handler) => void,
  admissions: TeamAdmissions,
  sshManager?: SshDeviceManager,
  linkBundle?: LinkBundleProvider,
): void {
  const path = '/api/space/devices'
  add('GET', path, async context => {
    context.response.setHeader('cache-control', 'private, no-store')
    member(context)
    return listSpaceDevices(context.stores, admissions, sshManager, linkBundle)
  })
  add('POST', `${path}/link`, requires('owner', what, async (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    member(context, true)
    const input = await body(context.request, false, 4096)
    const computer = input.nodeId === undefined || input.displayName !== undefined || input.platform !== undefined
      ? computerDetails(input.displayName, input.platform) : undefined
    const nodeId = input.nodeId === undefined ? `computer-${randomUUID()}` : teamId(text(input.nodeId, 'nodeId'))
    const harness: LinkHarness = input.harness === undefined
      ? (computer ? 'codex' : (() => { throw new HttpError(400, '缺少 harness 参数') })())
      : isLinkHarness(input.harness)
        ? input.harness
        : (() => { throw new HttpError(400, 'Team Link 不支持该 harness') })()
    const tags = validateDeviceTags(input.tags)
    return edit(context, space => admissions.issue(teamId(space), nodeId, () => forgetTeamDevice(context.stores, nodeId), computer, { harness, tags }))
  }))
  add('POST', `${path}/ssh`, requires('owner', what, async (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    member(context, true)
    if (!sshManager) throw new HttpError(503, 'Hub 未启用 SSH 托管直连')
    const input = await body(context.request, false, 4096)
    const computer = computerDetails(input.displayName, input.platform ?? 'linux')
    const ssh = validateSshConfig(input.ssh)
    const nodeId = input.nodeId === undefined ? `ssh-${randomUUID().slice(0, 12)}` : teamId(text(input.nodeId, 'nodeId'))
    const harness: LinkHarness = input.harness === undefined
      ? 'auto'
      : isLinkHarness(input.harness)
        ? input.harness
        : (() => { throw new HttpError(400, 'SSH 直连不支持该 harness') })()
    const tags = validateDeviceTags(input.tags)
    const space = teamId(spaceId(context.stores))
    const { record, token } = await edit(context, sp =>
      admissions.enrollSsh(teamId(sp), nodeId, () => forgetTeamDevice(context.stores, nodeId), computer, ssh, { harness, tags }),
    )
    const sshStatus = await sshManager.connect(space, record, token)
    return {
      nodeId: record.nodeId,
      displayName: record.displayName,
      platform: record.platform,
      harness: record.harness,
      ...(record.tags?.length ? { tags: record.tags } : {}),
      source: 'ssh' as const,
      status: 'offline' as const,
      ssh: record.ssh,
      sshState: sshStatus.state,
      ...(sshStatus.lastError ? { sshError: sshStatus.lastError } : {}),
    }
  }))
  add('POST', `${path}/:nodeId/reconnect`, requires('owner', what, async (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    member(context, true)
    if (!sshManager) throw new HttpError(503, 'Hub 未启用 SSH 托管直连')
    const nodeId = teamId(context.params.nodeId!)
    const space = teamId(spaceId(context.stores))
    const sshStatus = await edit(context, sp => sshManager.reconnect(teamId(sp), nodeId))
    return { ok: true, nodeId, sshState: sshStatus.state, ...(sshStatus.lastError ? { sshError: sshStatus.lastError } : {}) }
  }))
  add('POST', `${path}/update-all`, requires('owner', what, async (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    member(context, true)
    const asset = await linkBundle?.()
    if (!asset) throw new HttpError(404, 'Hub 尚未构建可下发的 meshonal-link.mjs')
    const by = requestUser(context.request) ?? 'owner'
    return requestAllTeamNodeUpdates(context.stores, asset.buildId, by)
  }))
  add('POST', `${path}/:nodeId/update`, requires('owner', what, async (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    member(context, true)
    const nodeId = teamId(context.params.nodeId!)
    const space = teamId(spaceId(context.stores))
    const links = await admissions.read(space)
    const entry = links?.get(nodeId)
    if (entry && 'source' in entry && entry.source === 'ssh' && sshManager) {
      const sshStatus = await sshManager.reconnect(space, nodeId)
      return { nodeId, status: 'reconnecting_ssh' as const, sshState: sshStatus.state }
    }
    const asset = await linkBundle?.()
    if (!asset) throw new HttpError(404, 'Hub 尚未构建可下发的 meshonal-link.mjs')
    const by = requestUser(context.request) ?? 'owner'
    return requestTeamNodeUpdate(context.stores, nodeId, asset.buildId, by)
  }))
  // 远端设备上的 Agent 安装、密钥下发、设备码登录与实时探测/列模型（docs/design/42 §6）
  async function assertDeviceSetupAccess(context: RequestContext, nodeId: string, requireOnline = true) {
    member(context, true)
    const space = spaceId(context.stores)
    const links = await admissions.read(space)
    const env = admissions.env.get(space)
    if (!links?.has(nodeId) && !env?.has(nodeId)) throw new HttpError(404, '设备不存在')
    if (requireOnline) {
      const presence = await teamPresence(context.stores)
      const seen = presence.get(nodeId)
      if (!seen?.online) throw new HttpError(409, '设备当前离线，请待设备上线后再操作')
    }
  }

  add('POST', `${path}/:nodeId/agents/:harness/install`, requires('owner', what, async context => {
    context.response.setHeader('cache-control', 'no-store')
    const nodeId = teamId(context.params.nodeId!)
    const harness = teamId(context.params.harness!)
    await assertDeviceSetupAccess(context, nodeId)
    if (!Object.hasOwn(AGENT_SETUP, harness)) throw new HttpError(404, `${harness} 没有内置安装配方`)
    const input = await body(context.request, true, 4096)
    const reason = text(input.reason, 'reason（安装原因）')
    await auditSpace(context.stores, actor(context.request, context.stores), reason, JSON.stringify({ action: 'device-install-agent', nodeId, harness }))
    return enqueueDeviceSetup(context.stores, { nodeId, kind: 'install', agent: harness })
  }))

  for (const method of ['PUT', 'DELETE'] as const) {
    add(method, `${path}/:nodeId/agents/:harness/keys/:env`, requires('owner', what, async context => {
      context.response.setHeader('cache-control', 'no-store')
      const nodeId = teamId(context.params.nodeId!)
      const harness = teamId(context.params.harness!)
      const envName = context.params.env!
      await assertDeviceSetupAccess(context, nodeId)
      const spec = Object.hasOwn(AGENT_SETUP, harness) ? AGENT_SETUP[harness] : undefined
      if (!spec?.keys?.some(key => key.env === envName)) throw new HttpError(404, `${harness} 不接受密钥 ${envName}`)
      const input = await body(context.request, true, 8192)
      const reason = text(input.reason, 'reason（修改原因）')
      const value = method === 'PUT' ? text(input.value, 'value') : undefined
      // 审计只记操作和变量名，绝不记密钥明文
      await auditSpace(context.stores, actor(context.request, context.stores), reason, JSON.stringify({ action: method === 'PUT' ? 'device-set-key' : 'device-delete-key', nodeId, harness, env: envName }))
      return enqueueDeviceSetup(context.stores, {
        nodeId,
        kind: method === 'PUT' ? 'set-key' : 'delete-key',
        agent: harness,
        env: envName,
        ...(value !== undefined ? { value } : {}),
      })
    }))
  }

  add('POST', `${path}/:nodeId/agents/:harness/login`, requires('owner', what, async context => {
    context.response.setHeader('cache-control', 'no-store')
    const nodeId = teamId(context.params.nodeId!)
    const harness = teamId(context.params.harness!)
    await assertDeviceSetupAccess(context, nodeId)
    const spec = Object.hasOwn(AGENT_SETUP, harness) ? AGENT_SETUP[harness] : undefined
    if (!spec?.login) throw new HttpError(404, `${harness} 没有内置登录流程`)
    const input = await body(context.request, true, 4096)
    const reason = text(input.reason, 'reason（登录原因）')
    await auditSpace(context.stores, actor(context.request, context.stores), reason, JSON.stringify({ action: 'device-login-agent', nodeId, harness }))
    return enqueueDeviceSetup(context.stores, { nodeId, kind: 'login', agent: harness })
  }))

  add('POST', `${path}/:nodeId/agents/:harness/probe`, requires('owner', what, async context => {
    context.response.setHeader('cache-control', 'no-store')
    const nodeId = teamId(context.params.nodeId!)
    const harness = teamId(context.params.harness!)
    await assertDeviceSetupAccess(context, nodeId)
    const input = await body(context.request, false, 4096)
    const listModels = input.listModels === true
    return enqueueDeviceSetup(context.stores, {
      nodeId,
      kind: listModels ? 'list-models' : 'probe',
      agent: harness,
    })
  }))

  add('GET', `${path}/:nodeId/setup-tasks/:taskId`, async context => {
    context.response.setHeader('cache-control', 'private, no-store')
    member(context)
    const nodeId = teamId(context.params.nodeId!)
    const taskId = teamId(context.params.taskId!)
    const task = getDeviceSetupTask(context.stores, nodeId, taskId)
    if (!task) throw new HttpError(404, '配置任务不存在（Hub 重启后记录会清空）')
    return task
  })

  add('DELETE', `${path}/:nodeId`, requires('owner', what, async (context: RequestContext) => {
    context.response.setHeader('cache-control', 'no-store')
    member(context, true)
    const nodeId = teamId(context.params.nodeId!)
    return edit(context, space => {
      const sp = teamId(space)
      sshManager?.disconnect(sp, nodeId)
      return admissions.revoke(sp, nodeId, () => forgetTeamDevice(context.stores, nodeId))
    })
  }))
}
