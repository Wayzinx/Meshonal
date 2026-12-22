import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  sha256,
  type UserDevice,
  type UserDeviceCreateLocalRequest,
  type UserDeviceCreateRequest,
  type UserDeviceCreateSshRequest,
  type UserDevicePairing,
  type UserDevicePatchRequest,
  type UserDeviceReconnectResponse,
} from '@meshonal/core'
import { HttpError } from './http.js'
import { browseLocalFolder } from './local-folders.js'
import type { LocalDeviceManager } from './local-device.js'
import { computerDetails, validateLocalConfig, validateSshConfig, type TeamAdmissions } from './team-admissions.js'
import { forgetTeamDevice, teamJobs, teamPresence, type TeamHubScope } from './team-hub.js'
import type { SshDeviceManager } from './team-ssh.js'
import { storagePath } from './team-storage.js'

export interface LocalDeviceDefaults {
  hostname: string
  platform: 'mac' | 'linux'
  projectDir?: string
  extraDirs?: string[]
}

/**
 * 账号的设备作用域（docs/design/46 §5）：Link 启动命令里 --space 的值，worker 协议按它找到机主的登记表和作业队列。
 * 带点号，和空间 ID（小写字母、数字、连字符）不会撞。
 */
export const accountScope = (userId: string): string => `u.${sha256(`meshonal-account\0${userId}`).slice(0, 32)}`
export const isAccountScope = (value: string): boolean => /^u\.[a-f0-9]{32}$/.test(value)

/** 账号级设备：登记在机主自己的作用域里，作业队列也按账号分开；只有机主本人能看到和派活。 */
export class AccountDevices {
  private readonly root: string

  constructor(
    private readonly admissions: TeamAdmissions,
    teamRoot: string,
    private readonly sshDevices?: SshDeviceManager,
    private readonly localDevices?: LocalDeviceManager,
  ) {
    this.root = storagePath(join(teamRoot, 'accounts'))
  }

  hub(ownerId: string): TeamHubScope {
    return {
      meshonalDir: join(this.root, accountScope(ownerId), '.meshonal'),
      config: { members: [{ id: ownerId, name: ownerId, role: 'owner' }] },
    }
  }

  /** worker 协议用：作用域里登记的设备都属于同一个机主，核对作用域确实是他的再给队列。 */
  async scopeFor(scope: string): Promise<TeamHubScope | undefined> {
    const records = await this.admissions.read(scope)
    const owner = [...records?.values() ?? []].find(record => record.account)?.account?.ownerId
    return owner && accountScope(owner) === scope ? this.hub(owner) : undefined
  }

  async list(ownerId: string): Promise<UserDevice[]> {
    const scope = accountScope(ownerId)
    const records = [...(await this.admissions.read(scope))?.values() ?? []].filter(record => record.account?.ownerId === ownerId)
    // 没登记过设备就不碰队列：读队列时的锁目录会顺带建出 Team Link 根目录，权限不是 0700，之后所有空间的配对都读不了
    if (!records.length) return []
    const hub = this.hub(ownerId)
    const [presence, jobs] = await Promise.all([teamPresence(hub), teamJobs(hub, ownerId)])
    const active = new Map<string, number>()
    for (const job of jobs) if (job.status === 'queued' || job.status === 'running') active.set(job.nodeId, (active.get(job.nodeId) ?? 0) + 1)
    const devices: UserDevice[] = []
    for (const record of records) {
      const base = {
        id: record.nodeId,
        displayName: record.displayName ?? record.nodeId,
        platform: record.platform ?? 'mac' as const,
        scope,
      }
      if (!('generation' in record)) {
        devices.push({ ...base, source: 'link', status: 'pending', expiresAt: new Date(record.expiresAt).toISOString() })
        continue
      }
      const source = record.source ?? 'link'
      // 同一节点换过凭据：旧进程留下的在线状态不算
      const seen = presence.get(record.nodeId)
      const node = seen?.generation === record.generation ? seen : undefined
      const sshStatus = source === 'ssh' ? this.sshDevices?.status(scope, record.nodeId) : undefined
      const localStatus = source === 'local' ? this.localDevices?.status(scope, record.nodeId) : undefined
      devices.push({
        ...base,
        source,
        status: node?.online ? 'online' : 'offline',
        ...(record.ssh ? { ssh: record.ssh } : {}),
        ...(sshStatus ? { sshState: node?.online ? ('connected' as const) : sshStatus.state, ...(sshStatus.lastError && !node?.online ? { sshError: sshStatus.lastError } : {}) } : {}),
        ...(record.local ? { local: record.local } : {}),
        ...(localStatus ? { localState: node?.online ? ('connected' as const) : localStatus.state, ...(localStatus.lastError && !node?.online ? { localError: localStatus.lastError } : {}) } : {}),
        ...(node ? { lastSeenAt: new Date(node.seenAt).toISOString() } : {}),
        ...(node?.agents?.length ? { agents: node.agents } : {}),
        ...(node?.dirs?.length ? { dirs: node.dirs } : {}),
        ...(active.get(record.nodeId) ? { activeCount: active.get(record.nodeId) } : {}),
        ...(node?.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
        ...(node?.linkVersion ? { linkVersion: node.linkVersion } : {}),
      })
    }
    return devices.sort((a, b) => Number(b.source === 'local') - Number(a.source === 'local') || a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id))
  }

  async device(ownerId: string, id: string): Promise<UserDevice | undefined> {
    return (await this.list(ownerId)).find(device => device.id === id)
  }

  async create(ownerId: string, input: UserDeviceCreateRequest): Promise<UserDevicePairing> {
    const computer = computerDetails(input.displayName, input.platform)
    const scope = accountScope(ownerId)
    const issued = await this.admissions.issueAccount(scope, `device-${randomUUID()}`, computer, ownerId)
    return this.pairing(ownerId, issued)
  }

  async createSsh(ownerId: string, input: UserDeviceCreateSshRequest): Promise<UserDevice> {
    if (!this.sshDevices) throw new HttpError(503, '当前 Hub 未启用 SSH 托管直连')
    const computer = computerDetails(input.displayName, input.platform ?? 'linux')
    const ssh = validateSshConfig(input.ssh)
    const scope = accountScope(ownerId)
    const nodeId = `ssh-${randomUUID().slice(0, 12)}`
    const { record, token } = await this.admissions.enrollAccountSsh(scope, nodeId, () => forgetTeamDevice(this.hub(ownerId), nodeId), computer, ssh, ownerId)
    await this.sshDevices.connect(scope, record, token)
    const device = await this.device(ownerId, nodeId)
    if (!device) throw new HttpError(500, 'SSH 设备登记失败')
    return device
  }

  async createLocal(ownerId: string, input: UserDeviceCreateLocalRequest, defaults: LocalDeviceDefaults): Promise<UserDevice> {
    if (!this.localDevices || !await this.localDevices.supported()) throw new HttpError(503, '当前 Hub 未启用本机直连运行时')
    const defaultHost = defaults.hostname.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, 64)
    const displayName = input.displayName?.trim() || defaultHost || (defaults.platform === 'mac' ? '本机 Mac' : '本机 Linux')
    const projectDir = input.projectDir?.trim() || defaults.projectDir
    if (!projectDir) throw new HttpError(400, '请指定一个工作目录')
    const dirs = input.dirs !== undefined ? input.dirs : (!input.projectDir?.trim() ? defaults.extraDirs : undefined)
    const computer = computerDetails(displayName, defaults.platform)
    const local = validateLocalConfig({
      projectDir,
      ...(dirs?.length ? { dirs } : {}),
      ...(input.workspaceRoots?.length ? { workspaceRoots: input.workspaceRoots } : {}),
      ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
    })
    const scope = accountScope(ownerId)
    const nodeId = `local-${randomUUID().slice(0, 8)}`
    const { record, token } = await this.admissions.enrollAccountLocal(scope, nodeId, () => forgetTeamDevice(this.hub(ownerId), nodeId), computer, local, ownerId)
    await this.localDevices.connect(scope, record, token)
    const device = await this.device(ownerId, nodeId)
    if (!device) throw new HttpError(500, '本机设备登记失败')
    return device
  }

  private async localPicker(ownerId: string, id: string) {
    const record = (await this.admissions.read(accountScope(ownerId)))?.get(id)
    if (record?.account?.ownerId !== ownerId || !('tokenHash' in record) || record.source !== 'local' || !record.local) {
      throw new HttpError(404, '本机设备不存在')
    }
    if (!this.localDevices?.supportsDirectoryPicker) throw new HttpError(503, '此 Hub 请通过「我的设备」管理工作目录。')
    return this.localDevices
  }

  async browseDirectory(ownerId: string, id: string, path: unknown) {
    await this.localPicker(ownerId, id)
    return browseLocalFolder(path)
  }

  async addDirectory(ownerId: string, id: string, path: unknown, dirId: string) {
    const manager = await this.localPicker(ownerId, id)
    const scope = accountScope(ownerId)
    const record = await this.admissions.appendLocalDirectory(scope, id, ownerId, path, dirId)
    manager.refreshDirectories(scope, record)
    return { id: dirId }
  }

  async pair(ownerId: string, id: string): Promise<UserDevicePairing> {
    const scope = accountScope(ownerId)
    const current = (await this.admissions.read(scope))?.get(id)
    if (current && 'source' in current && (current.source === 'ssh' || current.source === 'local')) {
      throw new HttpError(400, '托管设备无需配对码，请直接使用重连')
    }
    const issued = await this.admissions.accountCode(scope, id, ownerId, () => forgetTeamDevice(this.hub(ownerId), id))
    return this.pairing(ownerId, issued)
  }

  async reconnect(ownerId: string, id: string): Promise<UserDeviceReconnectResponse> {
    const scope = accountScope(ownerId)
    const current = (await this.admissions.read(scope))?.get(id)
    if (!current?.account || current.account.ownerId !== ownerId || !('tokenHash' in current)) {
      throw new HttpError(404, '设备不存在')
    }
    if (current.source === 'ssh') {
      if (!this.sshDevices) throw new HttpError(503, '当前 Hub 未启用 SSH 托管直连')
      const { record, token } = await this.admissions.rotateSshToken(scope, id, ownerId)
      const status = await this.sshDevices.connect(scope, record, token)
      return { ok: true, id, state: status.state, ...(status.lastError ? { error: status.lastError } : {}) }
    }
    if (current.source === 'local') {
      if (!this.localDevices) throw new HttpError(503, '当前 Hub 未启用本机直连运行时')
      const status = await this.localDevices.reconnect(scope, id, ownerId)
      return { ok: true, id, state: status.state, ...(status.lastError ? { error: status.lastError } : {}) }
    }
    throw new HttpError(400, 'Link 配对设备请在目标电脑重新运行启动命令')
  }

  async update(ownerId: string, id: string, input: UserDevicePatchRequest): Promise<UserDevice> {
    const scope = accountScope(ownerId)
    if (input.local !== undefined) {
      if (!this.localDevices) throw new HttpError(503, '当前 Hub 未启用本机直连运行时')
      const local = validateLocalConfig(input.local)
      const computer = input.displayName !== undefined
        ? computerDetails(input.displayName, input.platform ?? 'mac')
        : undefined
      const { record, token } = await this.admissions.updateAccountLocal(scope, id, ownerId, local, computer)
      await this.localDevices.connect(scope, record, token)
      const device = await this.device(ownerId, id)
      if (!device) throw new HttpError(404, '设备不存在')
      return device
    }
    return this.rename(ownerId, id, { displayName: input.displayName ?? '', platform: input.platform ?? 'mac' })
  }

  async rename(ownerId: string, id: string, input: UserDeviceCreateRequest): Promise<UserDevice> {
    await this.admissions.renameAccount(accountScope(ownerId), id, ownerId, computerDetails(input.displayName, input.platform))
    const device = await this.device(ownerId, id)
    if (!device) throw new HttpError(404, '设备不存在')
    return device
  }

  async remove(ownerId: string, id: string): Promise<void> {
    const scope = accountScope(ownerId)
    this.sshDevices?.disconnect(scope, id)
    this.localDevices?.disconnect(scope, id)
    await this.admissions.revoke(scope, id, () => forgetTeamDevice(this.hub(ownerId), id), owner => {
      if (owner !== ownerId) throw new HttpError(404, '设备不存在')
    })
  }

  /** Hub 启动时自动恢复所有账号下已登记的本机直连与 SSH 托管设备。 */
  async startManaged(): Promise<void> {
    const owners = await this.admissions.listAccountOwners()
    await Promise.all(owners.map(ownerId => {
      const scope = accountScope(ownerId)
      return Promise.all([
        this.sshDevices?.startSpace(scope),
        this.localDevices?.startScope(scope),
      ])
    }))
  }

  /** 本机首次启动 Hub 且账号从未登记过设备时，自动接入宿主机（已主动移除过的账号不再重复创建）。 */
  async ensureAutoLocal(ownerId: string, defaults: LocalDeviceDefaults): Promise<void> {
    if (!defaults.projectDir || !this.localDevices || !await this.localDevices.supported()) return
    const existing = await this.admissions.read(accountScope(ownerId)).catch(() => undefined)
    if (existing !== undefined) return
    await this.createLocal(ownerId, {}, defaults).catch(() => {})
  }

  private async pairing(ownerId: string, issued: { nodeId: string; code: string; expiresAt: string }): Promise<UserDevicePairing> {
    const device = await this.device(ownerId, issued.nodeId)
    if (!device) throw new HttpError(404, '设备不存在')
    return { device, scope: accountScope(ownerId), code: issued.code, expiresAt: issued.expiresAt }
  }
}
