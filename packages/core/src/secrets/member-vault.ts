import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { chmod, link, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { MemberCredentialView } from '../api.js'
import type { CredentialProvider, ResolvedCredential } from '../interfaces.js'
import { withFileLock } from '../store/file-lock.js'
import { assertNoSymlinks, isEnoent } from '../store/fs-utils.js'

interface EncryptedEntry {
  kind: 'pat' | 'oauth'
  iv: string
  tag: string
  ciphertext: string
  accountLabel?: string
  scopes?: string[]
  updatedAt: string
  expiresAt?: string
}

interface MemberVaultFile {
  version: 1
  entries: Record<string, EncryptedEntry>
}

const SAFE_SEG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function assertSeg(value: string, label: string): string {
  if (!SAFE_SEG.test(value)) throw new Error(`${label}不合法：${value}`)
  return value
}

export function defaultVaultRoot(): string {
  return process.env.MESHONAL_VAULT_DIR || join(homedir(), '.config', 'meshonal', 'vault')
}

function parseMasterKey(raw: string): Buffer {
  const trimmed = raw.trim()
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex')
  const buf = Buffer.from(trimmed, 'base64')
  if (buf.length !== 32) throw new Error('MESHONAL_VAULT_MASTER_KEY 必须是 32 字节（64 位 hex 或 base64）')
  return buf
}

async function loadOrCreateMasterKey(vaultRoot: string, explicitKey?: Buffer): Promise<Buffer> {
  if (explicitKey) {
    if (explicitKey.length !== 32) throw new Error('主密钥长度必须为 32 字节')
    return explicitKey
  }
  if (process.env.MESHONAL_VAULT_MASTER_KEY?.trim()) return parseMasterKey(process.env.MESHONAL_VAULT_MASTER_KEY)

  const keyFile = join(vaultRoot, 'vault.key')
  await assertNoSymlinks(vaultRoot, keyFile)
  try {
    return parseMasterKey(await readFile(keyFile, 'utf8'))
  } catch (err) {
    if (!isEnoent(err)) throw err
  }
  await mkdir(vaultRoot, { recursive: true, mode: 0o700 })
  await chmod(vaultRoot, 0o700)
  const key = randomBytes(32)
  const tmp = `${keyFile}.${randomUUID()}.tmp`
  try {
    const fh = await open(tmp, 'wx', 0o600)
    try { await fh.writeFile(key.toString('hex')); await fh.sync() } finally { await fh.close() }
    try {
      await link(tmp, keyFile)
      return key
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return parseMasterKey(await readFile(keyFile, 'utf8'))
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

function aadOf(spaceId: string, memberId: string, connectionId: string): Buffer {
  return Buffer.from(`${spaceId}\0${memberId}\0${connectionId}\0v1`, 'utf8')
}

/**
 * 成员个人凭据服务端加密库（docs/design/41 §3.1）：
 * - 按 spaceId + memberId 隔离文件，每条凭据独立随机 12B IV，AES-256-GCM + AAD 绑定空间/成员/连接防跨户挪用；
 * - 首发 PAT/Token 托管，同时实现统一 CredentialProvider 接口为 OAuth 留好无缝扩展位；
 * - 永不向前端或日志回显明文。
 */
export class EncryptedMemberVault implements CredentialProvider {
  readonly kind = 'pat' as const

  constructor(
    private readonly vaultRoot = defaultVaultRoot(),
    private readonly masterKey?: Buffer,
  ) {}

  private vaultPath(spaceId: string, memberId: string): string {
    return join(this.vaultRoot, 'spaces', assertSeg(spaceId, '空间 ID'), 'members', `${assertSeg(memberId, '成员 ID')}.vault.enc`)
  }

  private async readVault(file: string): Promise<MemberVaultFile> {
    try {
      const raw = await readFile(file, 'utf8')
      const parsed = JSON.parse(raw) as MemberVaultFile
      if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') return parsed
      throw new Error('凭据库格式损坏')
    } catch (err) {
      if (isEnoent(err)) return { version: 1, entries: {} }
      throw err
    }
  }

  private async writeVault(file: string, data: MemberVaultFile): Promise<void> {
    const dir = dirname(file)
    await assertNoSymlinks(dir, file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      const fh = await open(tmp, 'wx', 0o600)
      try { await fh.writeFile(JSON.stringify(data)); await fh.sync() } finally { await fh.close() }
      await rename(tmp, file)
    } finally {
      await rm(tmp, { force: true }).catch(() => {})
    }
  }

  async setPat(input: {
    spaceId: string
    memberId: string
    connectionId: string
    token: string
    accountLabel?: string
    scopes?: string[]
    expiresAt?: string
  }): Promise<MemberCredentialView> {
    if (!input.token.trim()) throw new Error('凭据 token 不能为空')
    const connId = assertSeg(input.connectionId, '连接 ID')
    const file = this.vaultPath(input.spaceId, input.memberId)
    const key = await loadOrCreateMasterKey(this.vaultRoot, this.masterKey)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aadOf(input.spaceId, input.memberId, connId))
    const encrypted = Buffer.concat([cipher.update(input.token.trim(), 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const updatedAt = new Date().toISOString()

    await withFileLock(file, async () => {
      const vault = await this.readVault(file)
      vault.entries[connId] = {
        kind: 'pat',
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: encrypted.toString('base64'),
        ...(input.accountLabel ? { accountLabel: input.accountLabel } : {}),
        ...(input.scopes?.length ? { scopes: input.scopes } : {}),
        updatedAt,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      }
      await this.writeVault(file, vault)
    })

    return {
      connectionId: connId,
      kind: 'pat',
      accountLabel: input.accountLabel,
      scopes: input.scopes,
      updatedAt,
      expiresAt: input.expiresAt,
      status: input.expiresAt && Date.parse(input.expiresAt) <= Date.now() ? 'expired' : 'valid',
    }
  }

  async resolve(ctx: { spaceId: string; memberId: string; connectionId: string }): Promise<ResolvedCredential | undefined> {
    const connId = assertSeg(ctx.connectionId, '连接 ID')
    const file = this.vaultPath(ctx.spaceId, ctx.memberId)
    const vault = await this.readVault(file)
    const entry = vault.entries[connId]
    if (!entry) return undefined
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now()) return undefined

    const key = await loadOrCreateMasterKey(this.vaultRoot, this.masterKey)
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'))
    decipher.setAAD(aadOf(ctx.spaceId, ctx.memberId, connId))
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(entry.ciphertext, 'base64')), decipher.final()]).toString('utf8')
    return {
      kind: entry.kind,
      token: plain,
      ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
      ...(entry.scopes ? { scopes: entry.scopes } : {}),
      ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
    }
  }

  async listViews(spaceId: string, memberId: string): Promise<MemberCredentialView[]> {
    const file = this.vaultPath(spaceId, memberId)
    const vault = await this.readVault(file)
    const now = Date.now()
    return Object.entries(vault.entries).map(([connectionId, e]) => ({
      connectionId,
      kind: e.kind,
      ...(e.accountLabel ? { accountLabel: e.accountLabel } : {}),
      ...(e.scopes ? { scopes: e.scopes } : {}),
      updatedAt: e.updatedAt,
      ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
      status: e.expiresAt && Date.parse(e.expiresAt) <= now ? 'expired' : 'valid',
    }))
  }

  async probe(ctx: { spaceId: string; memberId: string; connectionId: string }): Promise<{ ok: boolean; accountLabel?: string; reason?: string }> {
    try {
      const cred = await this.resolve(ctx)
      if (!cred) return { ok: false, reason: '未绑定有效个人凭据或已过期' }
      return { ok: true, accountLabel: cred.accountLabel }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  async revoke(ctx: { spaceId: string; memberId: string; connectionId: string }): Promise<void> {
    const connId = assertSeg(ctx.connectionId, '连接 ID')
    const file = this.vaultPath(ctx.spaceId, ctx.memberId)
    await withFileLock(file, async () => {
      const vault = await this.readVault(file)
      if (!(connId in vault.entries)) return
      delete vault.entries[connId]
      await this.writeVault(file, vault)
    })
  }
}
