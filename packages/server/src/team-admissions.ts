import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256, type DeviceGrant } from '@meshonal/core'
import { deviceLinkHarnesses } from '@meshonal/harness'
import { HttpError, text } from './http.js'
import { confirmLocalFolder, expandHome } from './local-folders.js'
import { teamId } from './team-hub.js'
import { checkTeamPath, missingFile, storagePath, teamFileLock, writeTeamJson } from './team-storage.js'

export const LINK_TTL_MS = 10 * 60_000
export const WORKER_TOKEN = /^[A-Za-z0-9_-]{32,256}$/
export const LINK_HARNESSES = deviceLinkHarnesses
export type LinkHarness = (typeof LINK_HARNESSES)[number]
const LINK_HARNESS_SET = new Set<string>(LINK_HARNESSES)
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
const DIGEST = /^[a-f0-9]{64}$/
const newSecret = () => randomBytes(32).toString('base64url')

export function isLinkHarness(value: unknown): value is LinkHarness {
  return typeof value === 'string' && LINK_HARNESS_SET.has(value)
}

export function validateDeviceTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 16) throw new HttpError(400, '设备标签必须是最多 16 项的字符串数组')
  const tags: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw new HttpError(400, '设备标签必须是字符串')
    const normalized = item.trim()
    if (!TAG_PATTERN.test(normalized)) throw new HttpError(400, `设备标签不合法：${item}`)
    if (!seen.has(normalized)) { seen.add(normalized); tags.push(normalized) }
  }
  return tags.length ? tags : undefined
}

export interface SshDeviceConfig {
  target: string
  port?: number
  projectDir: string
  concurrency?: number
  worktree?: boolean
}

export interface LocalDeviceConfig {
  projectDir: string
  dirs?: string[]
  workspaceRoots?: string[]
  concurrency?: number
}

function validateDirPath(raw: unknown, field: string, label: string): string {
  const dir = text(raw, field).trim()
  if (dir.length > 1024 || /[\p{Cc}\u2028\u2029]/u.test(dir)) {
    throw new HttpError(400, `${label}格式不合法`)
  }
  if ((!dir.startsWith('/') && !dir.startsWith('~/')) || dir === '/' || dir === '~/') {
    throw new HttpError(400, `${label}必须是绝对路径或 ~/子目录（不能是根目录或 $HOME 本身）`)
  }
  return dir
}

export function validateLocalConfig(raw: unknown): LocalDeviceConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, '缺少本机目录配置')
  const input = raw as Record<string, unknown>
  const projectDir = validateDirPath(input.projectDir, 'local.projectDir', '主工作目录')
  let dirs: string[] | undefined
  if (input.dirs !== undefined) {
    if (!Array.isArray(input.dirs) || input.dirs.length > 15) throw new HttpError(400, '额外工作目录最多 15 个')
    const seen = new Set<string>([projectDir])
    const list: string[] = []
    for (const item of input.dirs) {
      const dir = validateDirPath(item, 'local.dirs', '额外工作目录')
      if (!seen.has(dir)) { seen.add(dir); list.push(dir) }
    }
    if (list.length) dirs = list
  }
  let workspaceRoots: string[] | undefined
  if (input.workspaceRoots !== undefined) {
    if (!Array.isArray(input.workspaceRoots) || input.workspaceRoots.length > 8) throw new HttpError(400, '自动发现根目录最多 8 个')
    const seen = new Set<string>()
    const list: string[] = []
    for (const item of input.workspaceRoots) {
      const dir = validateDirPath(item, 'local.workspaceRoots', '自动发现根目录')
      if (!seen.has(dir)) { seen.add(dir); list.push(dir) }
    }
    if (list.length) workspaceRoots = list
  }
  let concurrency: number | undefined
  if (input.concurrency !== undefined) {
    if (typeof input.concurrency !== 'number' || !Number.isSafeInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 16) {
      throw new HttpError(400, '并发槽位必须是 1–16 的整数')
    }
    concurrency = input.concurrency
  }
  return {
    projectDir,
    ...(dirs ? { dirs } : {}),
    ...(workspaceRoots ? { workspaceRoots } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  }
}

const SSH_TARGET = /^[A-Za-z0-9._@:+-][A-Za-z0-9._@:+%-]{0,255}$/

export function validateSshConfig(raw: unknown): SshDeviceConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, '缺少 SSH 配置')
  const input = raw as Record<string, unknown>
  const target = text(input.target, 'ssh.target').trim()
  if (target.startsWith('-') || !SSH_TARGET.test(target)) {
    throw new HttpError(400, 'SSH 目标格式不合法（示例：user@10.0.0.1 或 ~/.ssh/config 别名）')
  }
  let port: number | undefined
  if (input.port !== undefined && input.port !== '') {
    const parsed = typeof input.port === 'string' && /^\d+$/.test(input.port.trim()) ? Number(input.port.trim()) : input.port
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new HttpError(400, 'SSH 端口必须是 1–65535 的整数')
    }
    port = parsed
  }
  const projectDir = text(input.projectDir, 'ssh.projectDir').trim()
  if (projectDir.length > 1024 || /[\p{Cc}\u2028\u2029]/u.test(projectDir)) {
    throw new HttpError(400, '远端项目目录格式不合法')
  }
  if ((!projectDir.startsWith('/') && !projectDir.startsWith('~/')) || projectDir === '/' || projectDir === '~/') {
    throw new HttpError(400, '远端项目目录必须是绝对路径或 ~/子目录（不能是根目录或 $HOME 本身）')
  }
  let concurrency: number | undefined
  if (input.concurrency !== undefined) {
    if (typeof input.concurrency !== 'number' || !Number.isSafeInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 16) {
      throw new HttpError(400, '并发槽位必须是 1–16 的整数')
    }
    concurrency = input.concurrency
  }
  if (input.worktree !== undefined && typeof input.worktree !== 'boolean') {
    throw new HttpError(400, 'worktree 选项必须是布尔值')
  }
  return {
    target,
    ...(port !== undefined ? { port } : {}),
    projectDir,
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
  }
}

export interface StaticAdmission {
  nodeId: string
  harness: string
  harnesses?: string[]
  tokenHash: string
  displayName?: string
  platform?: 'mac' | 'linux'
  tags?: string[]
}
interface Computer { displayName: string; platform: 'mac' | 'linux' }
interface PersonalLink { ownerId: string; allowedAgents: string[]; approved: boolean }
/** 账号级设备（docs/design/46 §5）：登记在机主自己的作用域里，不需要空间批准。 */
interface AccountLink { ownerId: string; grants?: DeviceGrant[] }
interface Pending extends Partial<Computer> { nodeId: string; harness: LinkHarness; tags?: string[]; codeHash: string; expiresAt: number; codeExpiresAt?: number; personal?: PersonalLink; account?: AccountLink }
export interface Enrolled extends Partial<Computer> {
  nodeId: string
  harness: LinkHarness
  tags?: string[]
  source?: 'link' | 'ssh' | 'local'
  ssh?: SshDeviceConfig
  local?: LocalDeviceConfig
  // 选择器添加的 dirs 已核对真实路径，重连后仍逐项复核，失效不影响其他项目。
  pickedDirs?: string[]
  tokenHash: string
  generation: string
  personal?: PersonalLink
  account?: AccountLink
}
type Link = Pending | Enrolled
type Registry = Map<string, Link>

export function admissionAllowsHarness(admission: StaticAdmission | Enrolled, harness: string): boolean {
  if (admission.harness === 'auto') return harness === 'auto' || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(harness)
  if ('harnesses' in admission && admission.harnesses?.includes(harness)) return true
  return admission.harness === harness
}

function digestMatches(digest: string, secret: string): boolean {
  return timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(sha256(secret), 'hex'))
}

function staticAdmissions(raw: string | undefined): Map<string, Map<string, StaticAdmission>> {
  const spaces = new Map<string, Map<string, StaticAdmission>>()
  if (raw === undefined) return spaces
  const used = new Set<string>()
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) throw new Error()
    for (const entry of value) {
      const { spaceId, nodeId, harness, harnesses, token, displayName, platform, tags } = entry ?? {}
      if (typeof token !== 'string' || !WORKER_TOKEN.test(token) || used.has(token)) throw new Error()
      const space = teamId(text(spaceId, 'spaceId'))
      const node = teamId(text(nodeId, 'nodeId'))
      const roster = spaces.get(space) ?? new Map<string, StaticAdmission>()
      if (roster.has(node)) throw new Error()
      const extraHarnesses = Array.isArray(harnesses)
        ? harnesses.map((item: unknown) => teamId(text(item, 'harnesses')))
        : undefined
      if (harnesses !== undefined && !extraHarnesses) throw new Error()
      const parsedDisplayName = displayName === undefined ? undefined : computerDetails(displayName, 'mac').displayName
      const parsedPlatform = platform === undefined ? undefined
        : platform === 'mac' || platform === 'linux' ? platform : (() => { throw new Error() })()
      const parsedTags = validateDeviceTags(tags)
      roster.set(node, {
        nodeId: node,
        harness: teamId(text(harness, 'harness')),
        ...(extraHarnesses?.length ? { harnesses: extraHarnesses } : {}),
        ...(parsedDisplayName !== undefined ? { displayName: parsedDisplayName } : {}),
        ...(parsedPlatform !== undefined ? { platform: parsedPlatform } : {}),
        ...(parsedTags ? { tags: parsedTags } : {}),
        tokenHash: sha256(token),
      })
      spaces.set(space, roster)
      used.add(token)
    }
    return spaces
  } catch {
    throw new Error('MESHONAL_TEAM_NODES 必须是合法的 [{spaceId,nodeId,harness,token}]，节点与 32–256 字符的 URL-safe token 不可重复')
  }
}

export function computerDetails(name: unknown, platform: unknown): Computer {
  const displayName = text(name, 'displayName').trim()
  if (displayName.length > 64 || /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(displayName)) {
    throw new HttpError(400, '电脑名称最多 64 个字符，且必须为单行')
  }
  if (platform !== 'mac' && platform !== 'linux') throw new HttpError(400, 'Link 仅支持 Mac 和 Linux')
  return { displayName, platform }
}

const ID_LIST = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(id => typeof id === 'string' && id !== 'auto' && teamId(id) === id)
function validGrants(grants: unknown): boolean {
  if (grants === undefined) return true
  return Array.isArray(grants) && new Set(grants.map(grant => grant?.spaceId)).size === grants.length
    && grants.every(grant => typeof grant?.spaceId === 'string' && teamId(grant.spaceId) === grant.spaceId && (grant.scope === 'tasks' || grant.scope === 'pipeline')
      && typeof grant.dir === 'string' && teamId(grant.dir) === grant.dir && ID_LIST(grant.agents) && typeof grant.grantedAt === 'string')
}

function decodeRegistry(value: { version: number; links: Link[] }): Registry {
  if (value?.version !== 1 || !Array.isArray(value.links)) throw new Error('Team Link 注册表格式不合法')
  const records: Registry = new Map()
  for (const record of value.links) {
    if (!record || typeof record.nodeId !== 'string' || teamId(record.nodeId) !== record.nodeId || !isLinkHarness(record.harness) || records.has(record.nodeId)) {
      throw new Error('Team Link 设备格式不合法')
    }
    if (record.displayName !== undefined || record.platform !== undefined) computerDetails(record.displayName, record.platform)
    if (record.tags !== undefined) validateDeviceTags(record.tags)
    if (record.personal && (typeof record.personal.ownerId !== 'string' || !record.personal.ownerId || typeof record.personal.approved !== 'boolean' || !Array.isArray(record.personal.allowedAgents) || !record.personal.allowedAgents.length || record.personal.allowedAgents.some(id => typeof id !== 'string' || id === 'auto' || teamId(id) !== id))) throw new Error('个人设备授权格式不合法')
    if (record.account && (typeof record.account.ownerId !== 'string' || !record.account.ownerId || record.personal || !validGrants(record.account.grants))) throw new Error('账号设备格式不合法')
    if ('ssh' in record && record.ssh !== undefined) validateSshConfig(record.ssh)
    if ('local' in record && record.local !== undefined) validateLocalConfig(record.local)
    if ('pickedDirs' in record && record.pickedDirs !== undefined && (!Array.isArray(record.pickedDirs) || record.pickedDirs.some(dir => !record.local?.dirs?.includes(dir)))) throw new Error('本机自选目录格式不合法')
    const valid = 'codeHash' in record
      ? typeof record.codeHash === 'string' && DIGEST.test(record.codeHash) && Number.isSafeInteger(record.expiresAt) && !('tokenHash' in record) && !('generation' in record)
      : typeof record.tokenHash === 'string' && DIGEST.test(record.tokenHash) && typeof record.generation === 'string' && record.generation.length > 0
    if (!valid) throw new Error('Team Link 凭据格式不合法')
    records.set(record.nodeId, record)
  }
  return records
}

export class TeamAdmissions {
  readonly env: ReturnType<typeof staticAdmissions>
  private readonly root: string

  constructor(root: string, raw: string | undefined) {
    this.root = storagePath(root)
    this.env = staticAdmissions(raw)
  }

  private file(space: string): string { return join(this.root, `${sha256(space)}.json`) }

  private async checkRoot(create = false): Promise<boolean> {
    await checkTeamPath(this.root)
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 })
    const info = await lstat(this.root).catch(error => { if (!missingFile(error)) throw error })
    if (!info) return false
    if (!info.isDirectory() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) {
      throw new Error('Team Link 目录必须仅由 Hub 用户访问')
    }
    return true
  }

  async read(space: string): Promise<Registry | undefined> {
    if (!await this.checkRoot()) return
    const file = await open(this.file(space), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (!missingFile(error)) throw error })
    if (!file) return
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink > 1 || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) {
        throw new Error('Team Link 注册表必须是私有普通文件')
      }
      return decodeRegistry(JSON.parse(await file.readFile('utf8')))
    } catch { throw new Error('无法读取 Team Link 注册表') }
    finally { await file.close() }
  }

  async listAccountOwners(): Promise<string[]> {
    if (!await this.checkRoot()) return []
    const files = await readdir(this.root).catch(() => [] as string[])
    const owners = new Set<string>()
    for (const name of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const path = join(this.root, name)
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
      if (!handle) continue
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.nlink > 1 || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) continue
        const records = decodeRegistry(JSON.parse(await handle.readFile('utf8')))
        for (const record of records.values()) {
          if (record.account?.ownerId) owners.add(record.account.ownerId)
        }
      } catch {}
      finally { await handle.close() }
    }
    return [...owners]
  }

  private async write(space: string, links: Registry): Promise<void> {
    await this.checkRoot()
    await writeTeamJson(this.file(space), { version: 1, links: [...links.values()] })
  }

  private async locked<T>(space: string, create: boolean, fn: (records: Registry, exists: boolean) => Promise<T>): Promise<T> {
    if (!await this.checkRoot(create)) return fn(new Map(), false)
    return teamFileLock(this.file(space), async () => {
      const records = await this.read(space)
      return fn(records ?? new Map(), records !== undefined)
    })
  }

  issue(space: string, nodeId: string, reset: () => Promise<void>, computer?: Computer, options?: { harness?: LinkHarness; tags?: string[] }) {
    const harness: LinkHarness = options?.harness ?? 'codex'
    return this.locked(space, true, async records => {
      const current = records.get(nodeId)
      if (this.env.get(space)?.has(nodeId) || current?.personal || (current && 'tokenHash' in current)) {
        throw new HttpError(409, '此节点 ID 已登记')
      }
      await reset()
      for (const [id, link] of records) {
        if ('expiresAt' in link && link.expiresAt <= Date.now()) records.delete(id)
      }
      const details = computer ?? (current && { displayName: current.displayName, platform: current.platform })
      const tags = options?.tags ?? current?.tags
      const code = newSecret()
      const expiresAt = Date.now() + LINK_TTL_MS
      records.set(nodeId, { ...details, ...(tags?.length ? { tags } : {}), nodeId, harness, codeHash: sha256(code), expiresAt })
      await this.write(space, records)
      return { ...details, ...(tags?.length ? { tags } : {}), nodeId, harness, code, expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  requestPersonal(space: string, nodeId: string, computer: Computer, ownerId: string, allowedAgents: string[]) {
    return this.locked(space, true, async records => {
      for (const [id, record] of records) if ('expiresAt' in record && record.expiresAt <= Date.now()) records.delete(id)
      if (this.env.get(space)?.has(nodeId) || records.has(nodeId)) throw new HttpError(409, '设备已登记')
      if ([...records.values()].filter(record => record.personal?.ownerId === ownerId).length >= 16) throw new HttpError(409, '个人设备已达到空间上限')
      const record: Pending = { ...computer, nodeId, harness: 'auto', personal: { ownerId, allowedAgents, approved: false }, codeHash: sha256(newSecret()), expiresAt: Date.now() + 7 * 86400_000 }
      records.set(nodeId, record)
      await this.write(space, records)
      return { nodeId, status: 'awaiting_approval' as const }
    })
  }

  approvePersonal(space: string, nodeId: string, check: (ownerId: string) => void) {
    return this.locked(space, false, async records => {
      const record = records.get(nodeId)
      if (!record?.personal || !('codeHash' in record) || record.expiresAt <= Date.now()) throw new HttpError(404, '设备申请不存在或已过期')
      check(record.personal.ownerId)
      record.personal.approved = true
      await this.write(space, records)
      return { ok: true }
    })
  }

  personalCode(space: string, nodeId: string, ownerId: string) {
    return this.locked(space, false, async records => {
      const record = records.get(nodeId)
      if (!record?.personal || !('codeHash' in record) || record.personal.ownerId !== ownerId || record.expiresAt <= Date.now()) throw new HttpError(404, '设备申请不存在或已过期')
      if (!record.personal.approved) throw new HttpError(409, '设备仍在等待空间 Owner 批准')
      const code = newSecret()
      record.codeHash = sha256(code)
      // 连接码有效期独立于申请有效期；申请未过期即可重新领取。
      record.codeExpiresAt = Math.min(record.expiresAt, Date.now() + LINK_TTL_MS)
      await this.write(space, records)
      return { nodeId, code, harness: record.harness, displayName: record.displayName, platform: record.platform, expiresAt: new Date(record.codeExpiresAt).toISOString() }
    })
  }

  /**
   * 账号级设备（docs/design/46 §5）：机主在自己的作用域里登记，不需要空间批准。
   * 待配对的记录不会因为码过期被清掉，过期了重新领码即可。
   */
  issueAccount(scope: string, nodeId: string, computer: Computer, ownerId: string) {
    return this.locked(scope, true, async records => {
      if (records.has(nodeId)) throw new HttpError(409, '设备已登记')
      if (records.size >= 32) throw new HttpError(409, '最多登记 32 台设备，请先移除不用的')
      const code = newSecret()
      const expiresAt = Date.now() + LINK_TTL_MS
      records.set(nodeId, { ...computer, nodeId, harness: 'auto', account: { ownerId }, codeHash: sha256(code), expiresAt })
      await this.write(scope, records)
      return { nodeId, code, expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  /** 重新领配对码：已连上的设备回到待配对，旧 Link 的凭据随即失效（reset 结束它的作业）。 */
  accountCode(scope: string, nodeId: string, ownerId: string, reset: () => Promise<void>) {
    return this.locked(scope, false, async records => {
      const record = records.get(nodeId)
      if (!record?.account || record.account.ownerId !== ownerId) throw new HttpError(404, '设备不存在')
      if ('tokenHash' in record) await reset()
      const code = newSecret()
      const expiresAt = Date.now() + LINK_TTL_MS
      records.set(nodeId, {
        nodeId,
        harness: record.harness,
        ...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
        ...(record.platform !== undefined ? { platform: record.platform } : {}),
        account: record.account,
        codeHash: sha256(code),
        expiresAt,
      })
      await this.write(scope, records)
      return { nodeId, code, expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  /** 改设备显示名。 */
  renameAccount(scope: string, nodeId: string, ownerId: string, computer: Computer) {
    return this.locked(scope, false, async records => {
      const record = records.get(nodeId)
      if (!record?.account || record.account.ownerId !== ownerId) throw new HttpError(404, '设备不存在')
      record.displayName = computer.displayName
      record.platform = computer.platform
      await this.write(scope, records)
    })
  }

  /** 借给空间、改范围或收回（docs/design/43 第二阶段）；grant 不给就是收回。check 在写盘前核对操作人。 */
  setGrant(scope: string, nodeId: string, spaceId: string, grant: DeviceGrant | undefined, check: (ownerId: string) => void) {
    return this.locked(scope, false, async records => {
      const record = records.get(nodeId)
      if (!record?.account) throw new HttpError(404, '设备不存在')
      check(record.account.ownerId)
      const grants = [...(record.account.grants ?? []).filter(item => item.spaceId !== spaceId), ...(grant ? [grant] : [])]
      if (grants.length > 16) throw new HttpError(409, '一台设备最多借给 16 个空间')
      const { grants: _, ...account } = record.account
      record.account = { ...account, ...(grants.length ? { grants } : {}) }
      await this.write(scope, records)
      return grants
    })
  }

  exchange(space: string, nodeId: string, code: string, harness?: LinkHarness, checkPersonal?: (ownerId: string) => void) {
    return this.locked(space, false, async records => {
      const record = records.get(nodeId)
      if (this.env.get(space)?.has(nodeId) || !record || !('codeHash' in record) || record.expiresAt <= Date.now() || !digestMatches(record.codeHash, code)) {
        throw new HttpError(401, 'Team Link 连接码无效或已失效')
      }
      if (record.personal) {
        if (!record.personal.approved || !record.codeExpiresAt || record.codeExpiresAt <= Date.now() || !checkPersonal) throw new HttpError(401, '个人设备连接码无效或已失效')
        checkPersonal(record.personal.ownerId)
      }
      if (record.account) {
        if (!checkPersonal) throw new HttpError(401, '设备配对码无效或已失效')
        checkPersonal(record.account.ownerId)
      }
      if (harness !== undefined && harness !== record.harness) {
        throw new HttpError(400, `Team Link harness 不匹配（期望 ${record.harness}）`)
      }
      const token = newSecret()
      records.set(nodeId, {
        nodeId,
        harness: record.harness,
        ...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
        ...(record.platform !== undefined ? { platform: record.platform } : {}),
        ...(record.tags?.length ? { tags: record.tags } : {}),
        ...(record.personal ? { personal: record.personal } : {}),
        ...(record.account ? { account: record.account } : {}),
        tokenHash: sha256(token),
        generation: randomUUID(),
      })
      await this.write(space, records)
      return { token }
    })
  }

  enrollSsh(
    space: string,
    nodeId: string,
    reset: () => Promise<void>,
    computer: Computer,
    ssh: SshDeviceConfig,
    options?: { harness?: LinkHarness; tags?: string[] },
  ) {
    const harness: LinkHarness = options?.harness ?? 'auto'
    return this.locked(space, true, async records => {
      if (this.env.get(space)?.has(nodeId) || records.has(nodeId)) {
        throw new HttpError(409, '此节点 ID 已登记')
      }
      await reset()
      const token = newSecret()
      const enrolled: Enrolled = {
        nodeId,
        harness,
        displayName: computer.displayName,
        platform: computer.platform,
        ...(options?.tags?.length ? { tags: options.tags } : {}),
        source: 'ssh',
        ssh,
        tokenHash: sha256(token),
        generation: randomUUID(),
      }
      records.set(nodeId, enrolled)
      await this.write(space, records)
      return { record: enrolled, token }
    })
  }

  enrollAccountSsh(
    scope: string,
    nodeId: string,
    reset: () => Promise<void>,
    computer: Computer,
    ssh: SshDeviceConfig,
    ownerId: string,
  ) {
    return this.locked(scope, true, async records => {
      if (records.has(nodeId)) throw new HttpError(409, '设备已登记')
      if (records.size >= 32) throw new HttpError(409, '最多登记 32 台设备，请先移除不用的')
      await reset()
      const token = newSecret()
      const enrolled: Enrolled = {
        nodeId,
        harness: 'auto',
        displayName: computer.displayName,
        platform: computer.platform,
        source: 'ssh',
        ssh,
        account: { ownerId },
        tokenHash: sha256(token),
        generation: randomUUID(),
      }
      records.set(nodeId, enrolled)
      await this.write(scope, records)
      return { record: enrolled, token }
    })
  }

  enrollAccountLocal(
    scope: string,
    nodeId: string,
    reset: () => Promise<void>,
    computer: Computer,
    local: LocalDeviceConfig,
    ownerId: string,
  ) {
    return this.locked(scope, true, async records => {
      if ([...records.values()].some(record => 'source' in record && record.source === 'local')) {
        throw new HttpError(409, '已接入本机设备，可直接修改工作目录或重连')
      }
      if (records.has(nodeId)) throw new HttpError(409, '设备已登记')
      if (records.size >= 32) throw new HttpError(409, '最多登记 32 台设备，请先移除不用的')
      await reset()
      const token = newSecret()
      const enrolled: Enrolled = {
        nodeId,
        harness: 'auto',
        displayName: computer.displayName,
        platform: computer.platform,
        source: 'local',
        local,
        account: { ownerId },
        tokenHash: sha256(token),
        generation: randomUUID(),
      }
      records.set(nodeId, enrolled)
      await this.write(scope, records)
      return { record: enrolled, token }
    })
  }

  appendLocalDirectory(scope: string, nodeId: string, ownerId: string, path: unknown, id: string) {
    return this.locked(scope, false, async records => {
      const current = records.get(nodeId)
      if (!current?.account || current.account.ownerId !== ownerId || !('tokenHash' in current) || current.source !== 'local' || !current.local) {
        throw new HttpError(404, '本机设备不存在')
      }
      const folder = await confirmLocalFolder(path, id)
      const { projectDir, dirs = [] } = current.local
      if (dirs.includes(folder)) return current
      const fixed = [projectDir, ...dirs.filter(dir => !current.pickedDirs?.includes(dir))]
      const known = await Promise.all(fixed.map(dir => realpath(expandHome(dir)).catch(() => undefined)))
      if (known.includes(folder)) return current
      if (dirs.length >= 15) throw new HttpError(409, '已达到 16 个工作目录的上限，请先在「我的设备」中移除不用的目录。')
      const local = validateLocalConfig({ ...current.local, dirs: [...dirs, folder] })
      const updated: Enrolled = { ...current, local, pickedDirs: [...(current.pickedDirs ?? []), folder] }
      records.set(nodeId, updated)
      await this.write(scope, records)
      return updated
    })
  }

  updateAccountLocal(
    scope: string,
    nodeId: string,
    ownerId: string,
    local: LocalDeviceConfig,
    computer?: Partial<Computer>,
  ) {
    return this.locked(scope, false, async records => {
      const current = records.get(nodeId)
      if (!current?.account || current.account.ownerId !== ownerId || !('tokenHash' in current) || current.source !== 'local') {
        throw new HttpError(404, '本机设备不存在')
      }
      const token = newSecret()
      const updated: Enrolled = {
        ...current,
        ...(computer?.displayName !== undefined ? { displayName: computer.displayName } : {}),
        ...(computer?.platform !== undefined ? { platform: computer.platform } : {}),
        local,
        pickedDirs: current.pickedDirs?.filter(dir => local.dirs?.includes(dir)),
        tokenHash: sha256(token),
        generation: randomUUID(),
      }
      records.set(nodeId, updated)
      await this.write(scope, records)
      return { record: updated, token }
    })
  }

  rotateSshToken(space: string, nodeId: string, ownerId?: string) {
    return this.locked(space, false, async records => {
      const current = records.get(nodeId)
      if (!current || !('tokenHash' in current) || current.source !== 'ssh' || !current.ssh) {
        throw new HttpError(404, 'SSH 托管设备不存在')
      }
      if (ownerId !== undefined && current.account?.ownerId !== ownerId) {
        throw new HttpError(404, 'SSH 托管设备不存在')
      }
      const token = newSecret()
      // 同步轮换 generation，让重连后的新隧道立即接管，不必等待旧会话 30 秒租约自然过期。
      const updated: Enrolled = { ...current, tokenHash: sha256(token), generation: randomUUID() }
      records.set(nodeId, updated)
      await this.write(space, records)
      return { record: updated, token }
    })
  }

  rotateLocalToken(scope: string, nodeId: string, ownerId?: string) {
    return this.locked(scope, false, async records => {
      const current = records.get(nodeId)
      if (!current || !('tokenHash' in current) || current.source !== 'local' || !current.local) {
        throw new HttpError(404, '本机设备不存在')
      }
      if (ownerId !== undefined && current.account?.ownerId !== ownerId) {
        throw new HttpError(404, '本机设备不存在')
      }
      const token = newSecret()
      const updated: Enrolled = { ...current, tokenHash: sha256(token), generation: randomUUID() }
      records.set(nodeId, updated)
      await this.write(scope, records)
      return { record: updated, token }
    })
  }

  async listLocalEntries(scope: string): Promise<Enrolled[]> {
    const records = await this.read(scope)
    if (!records) return []
    const list: Enrolled[] = []
    for (const record of records.values()) {
      if ('tokenHash' in record && record.source === 'local' && record.local) list.push(record)
    }
    return list
  }

  async listSshEntries(space: string): Promise<Enrolled[]> {
    const records = await this.read(space)
    if (!records) return []
    const list: Enrolled[] = []
    for (const record of records.values()) {
      if ('tokenHash' in record && record.source === 'ssh' && record.ssh) list.push(record)
    }
    return list
  }

  revoke(space: string, nodeId: string, reset: () => Promise<void>, check?: (ownerId?: string) => void) {
    return this.locked(space, false, async records => {
      if (this.env.get(space)?.has(nodeId)) throw new HttpError(409, '环境变量登记的节点不可在此撤销')
      const record = records.get(nodeId)
      if (!record) throw new HttpError(404, '节点不存在')
      check?.(record.personal?.ownerId ?? record.account?.ownerId)
      await reset()
      records.delete(nodeId)
      await this.write(space, records)
      return { ok: true }
    })
  }

  authorize<T>(space: string, nodeId: string, token: string | undefined, use: (admission: StaticAdmission | Enrolled) => Promise<T>): Promise<T> {
    const useIfValid = async (admission: StaticAdmission | Link | undefined) => {
      if (!admission || !('tokenHash' in admission) || !token || !digestMatches(admission.tokenHash, token)) {
        throw new HttpError(401, 'Worker 凭据不匹配')
      }
      return use(admission)
    }
    const env = this.env.get(space)?.get(nodeId)
    if (env) return useIfValid(env)
    return this.locked(space, false, (records, exists) => {
      if (this.env.size === 0 && !exists) throw new HttpError(404, 'Worker API 不存在')
      return useIfValid(records.get(nodeId))
    })
  }
}
