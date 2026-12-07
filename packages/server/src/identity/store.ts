import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 平台账号（docs/design/44）：id 就是各空间 members[].id 用的那个主体，全 Hub 唯一且不变。 */
export interface PlatformIdentity {
  provider: string
  subject: string
  tenant?: string
  login?: string
  linkedAt: string
}

export interface PlatformUser {
  id: string
  name: string
  avatarUrl?: string
  /** 各登录方式确认过的邮箱 */
  emails: string[]
  identities: PlatformIdentity[]
  admin?: boolean
  disabled?: boolean
  createdAt: string
  lastLoginAt?: string
}

/** 只存令牌的 sha256；id 是给"管理登录设备"用的短标识，不能拿来登录。 */
export interface PlatformSession {
  id: string
  hash: string
  userId: string
  createdAt: string
  expiresAt: string
  userAgent?: string
}

export interface PlatformInvite {
  hash: string
  spaceId: string
  memberId: string
  createdBy: string
  createdAt: string
  expiresAt: string
  usedBy?: string
  usedAt?: string
}

export interface SetupProviderRef { id: 'github' | 'feishu' | 'google' | 'wechat'; credential: string }

interface Data { version: 1; users: PlatformUser[]; sessions: PlatformSession[]; invites: PlatformInvite[]; setupProvider?: SetupProviderRef }

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
export const newToken = () => randomBytes(32).toString('base64url')

/**
 * 一个 JSON 文件（0600，目录 0700），常驻内存；写操作串行，先写临时文件再 rename。
 * Hub 是单进程，读不必每次碰盘。
 */
export class IdentityStore {
  private data: Data = { version: 1, users: [], sessions: [], invites: [] }
  private writes = Promise.resolve()
  private readonly file: string

  constructor(private readonly root: string) {
    this.file = join(root, 'identity.json')
  }

  async load(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8')) as Partial<Data>
      this.data = { version: 1, users: value.users ?? [], sessions: value.sessions ?? [], invites: value.invites ?? [], setupProvider: value.setupProvider }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`读取账号库失败：${(error as Error).message}`)
    }
  }

  get setupProvider(): SetupProviderRef | undefined { return this.data.setupProvider }
  get users(): readonly PlatformUser[] { return this.data.users }
  get sessions(): readonly PlatformSession[] { return this.data.sessions }
  get invites(): readonly PlatformInvite[] { return this.data.invites }

  user(id: string): PlatformUser | undefined { return this.data.users.find(user => user.id === id) }
  byIdentity(provider: string, subject: string): PlatformUser | undefined {
    return this.data.users.find(user => user.identities.some(item => item.provider === provider && item.subject === subject))
  }

  /** 改完写盘；fn 里抛错不写。 */
  async update<T>(fn: (data: Data) => T): Promise<T> {
    const run = this.writes.then(async () => {
      const draft = structuredClone(this.data)
      const result = fn(draft)
      // 第一次写时才建目录：没启用登录、没人登录过时不在磁盘上留东西
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      await chmod(this.root, 0o700)
      const temp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(temp, `${JSON.stringify(draft, null, 2)}\n`, { mode: 0o600 })
        await rename(temp, this.file)
      } finally { await rm(temp, { force: true }) }
      this.data = draft
      return result
    })
    this.writes = run.then(() => undefined, () => undefined)
    return run
  }
}
