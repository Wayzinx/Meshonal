import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { sha256, type UserDevice, type UserDeviceCreateRequest, type UserDevicePairing } from '@meshonal/core'
import { HttpError } from './http.js'
import { computerDetails, type TeamAdmissions } from './team-admissions.js'
import { forgetTeamDevice, teamJobs, teamPresence, type TeamHubScope } from './team-hub.js'
import { storagePath } from './team-storage.js'

/**
 * 账号的设备作用域（docs/design/46 §5）：Link 启动命令里 --space 的值，worker 协议按它找到机主的登记表和作业队列。
 * 带点号，和空间 ID（小写字母、数字、连字符）不会撞。
 */
export const accountScope = (userId: string): string => `u.${sha256(`meshonal-account\0${userId}`).slice(0, 32)}`
export const isAccountScope = (value: string): boolean => /^u\.[a-f0-9]{32}$/.test(value)

/** 账号级设备：登记在机主自己的作用域里，作业队列也按账号分开；只有机主本人能看到和派活。 */
export class AccountDevices {
  private readonly root: string

  constructor(private readonly admissions: TeamAdmissions, teamRoot: string) {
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
    const records = [...(await this.admissions.read(accountScope(ownerId)))?.values() ?? []].filter(record => record.account?.ownerId === ownerId)
    // 没登记过设备就不碰队列：读队列时的锁目录会顺带建出 Team Link 根目录，权限不是 0700，之后所有空间的配对都读不了
    if (!records.length) return []
    const hub = this.hub(ownerId)
    const [presence, jobs] = await Promise.all([teamPresence(hub), teamJobs(hub, ownerId)])
    const active = new Map<string, number>()
    for (const job of jobs) if (job.status === 'queued' || job.status === 'running') active.set(job.nodeId, (active.get(job.nodeId) ?? 0) + 1)
    const devices: UserDevice[] = []
    for (const record of records) {
      const base = { id: record.nodeId, displayName: record.displayName ?? record.nodeId, platform: record.platform ?? 'mac' as const }
      if (!('generation' in record)) {
        devices.push({ ...base, status: 'pending', expiresAt: new Date(record.expiresAt).toISOString() })
        continue
      }
      // 同一节点换过凭据：旧进程留下的在线状态不算
      const seen = presence.get(record.nodeId)
      const node = seen?.generation === record.generation ? seen : undefined
      devices.push({
        ...base,
        status: node?.online ? 'online' : 'offline',
        ...(node ? { lastSeenAt: new Date(node.seenAt).toISOString() } : {}),
        ...(node?.agents?.length ? { agents: node.agents } : {}),
        ...(node?.dirs?.length ? { dirs: node.dirs } : {}),
        ...(active.get(record.nodeId) ? { activeCount: active.get(record.nodeId) } : {}),
        ...(node?.maxConcurrency !== undefined ? { maxConcurrency: node.maxConcurrency } : {}),
        ...(node?.linkVersion ? { linkVersion: node.linkVersion } : {}),
      })
    }
    return devices.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id))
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

  async pair(ownerId: string, id: string): Promise<UserDevicePairing> {
    const issued = await this.admissions.accountCode(accountScope(ownerId), id, ownerId, () => forgetTeamDevice(this.hub(ownerId), id))
    return this.pairing(ownerId, issued)
  }

  async rename(ownerId: string, id: string, input: UserDeviceCreateRequest): Promise<UserDevice> {
    await this.admissions.renameAccount(accountScope(ownerId), id, ownerId, computerDetails(input.displayName, input.platform))
    const device = await this.device(ownerId, id)
    if (!device) throw new HttpError(404, '设备不存在')
    return device
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await this.admissions.revoke(accountScope(ownerId), id, () => forgetTeamDevice(this.hub(ownerId), id), owner => {
      if (owner !== ownerId) throw new HttpError(404, '设备不存在')
    })
  }

  private async pairing(ownerId: string, issued: { nodeId: string; code: string; expiresAt: string }): Promise<UserDevicePairing> {
    const device = await this.device(ownerId, issued.nodeId)
    if (!device) throw new HttpError(404, '设备不存在')
    return { device, scope: accountScope(ownerId), code: issued.code, expiresAt: issued.expiresAt }
  }
}
