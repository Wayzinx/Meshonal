import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { EncryptedMemberVault, defaultVaultRoot, withFileLock } from '@meshonal/core'
import { body, HttpError, json } from '../http.js'
import { authCookies, readCookie } from './http.js'
import { loginProvidersFromEnv, type LoginProvider } from './providers.js'
import type { IdentityService } from './service.js'
import { newToken, tokenHash, type SetupProviderRef } from './store.js'

const PROVIDERS = ['feishu', 'github', 'google', 'wechat'] as const
const TTL = 600
const PREFIX = '/api/auth/setup'
const CODE_PATH = `${PREFIX}/code`
const SETUP_CODE_FILE = '.setup-code'
type ProviderId = SetupProviderRef['id']

export interface SetupCodeRecord {
  code: string
  pid: number
  url: string
  updatedAt: string
}

async function writeSetupCodeFile(root: string, code: string, url: string): Promise<void> {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const file = join(root, SETUP_CODE_FILE)
    const temp = join(root, `.setup-code.${randomUUID()}.tmp`)
    const payload: SetupCodeRecord = { code, pid: process.pid, url, updatedAt: new Date().toISOString() }
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.chmod(0o600)
      await handle.writeFile(JSON.stringify(payload))
      await handle.sync()
    } finally { await handle.close() }
    await rename(temp, file).catch(async error => { await unlink(temp).catch(() => {}); throw error })
  } catch {}
}

async function clearSetupCodeFile(root: string): Promise<void> {
  await rm(join(root, SETUP_CODE_FILE), { force: true }).catch(() => {})
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 读取本机运行中 Hub 写入的私有 0600 配置码文件（供 `meshonal auth setup-code` 使用）。 */
export async function readSetupCodeFile(root: string): Promise<SetupCodeRecord | undefined> {
  const file = join(root, SETUP_CODE_FILE)
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
  if (!handle) return undefined
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink > 1 || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) return undefined
    const parsed = JSON.parse(await handle.readFile('utf8')) as Partial<SetupCodeRecord>
    if (typeof parsed.code !== 'string' || !parsed.code || typeof parsed.pid !== 'number' || typeof parsed.url !== 'string') return undefined
    if (!pidAlive(parsed.pid)) return undefined
    return parsed as SetupCodeRecord
  } catch { return undefined }
  finally { await handle.close() }
}
type Owner = NonNullable<Awaited<ReturnType<IdentityService['setupOwner']>>>
type App = { id: ProviderId; clientId: string; secret: string; region?: 'cn' | 'intl' }
type Pending = { app: App; provider: LoginProvider; owner: Owner; origin: string; state: string; verifier: string; nonce: string; expires: number }

function providerFor(app: App, fetcher?: typeof fetch): LoginProvider {
  const prefix = `MESHONAL_AUTH_${app.id.toUpperCase()}`
  const env = app.id === 'feishu' ? { MESHONAL_AUTH_FEISHU: '1', [`${prefix}_APP_ID`]: app.clientId, [`${prefix}_APP_SECRET`]: app.secret, [`${prefix}_REGION`]: app.region }
    : app.id === 'wechat' ? { [`${prefix}_APP_ID`]: app.clientId, [`${prefix}_APP_SECRET`]: app.secret }
      : { [`${prefix}_CLIENT_ID`]: app.clientId, [`${prefix}_CLIENT_SECRET`]: app.secret }
  return loginProvidersFromEnv(env, fetcher)[0]!
}

function field(input: Record<string, unknown>, key: string, label: string): string {
  const value = input[key]
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw new HttpError(400, `${label}不能为空或超过 512 字符`)
  return value.trim()
}

export function publicLoginOrigin(raw?: string): string | undefined {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) return undefined
    return url.origin
  } catch { return undefined }
}

function redirect(response: ServerResponse, location: string, cookies: string[]) {
  response.writeHead(302, { location, 'cache-control': 'no-store', 'set-cookie': cookies }); response.end()
}

interface Options {
  root: string
  service: IdentityService
  publicUrl?: string
  env: NodeJS.ProcessEnv
  local(request: IncomingMessage): boolean
  gateway: boolean
  fetcher?: typeof fetch
  onEnable(): void
}

export async function createLoginSetup({ root, service, publicUrl, env, local, gateway, fetcher, onEnable }: Options) {
  // 不是空间或成员凭据：单独命名空间，项目内的凭据 API 不会读到它。
  const scope = { spaceId: tokenHash(root), memberId: 'hub-auth' }
  const vault = new EncryptedMemberVault(join(defaultVaultRoot(), 'hub-auth'))
  const ref = service.store.setupProvider
  if (ref && !service.providers.some(provider => provider.id === ref.id)) {
    const saved = await vault.resolve({ ...scope, connectionId: ref.credential })
    if (!saved) throw new Error('Hub 登录配置的密钥缺失；请恢复密钥库后重启。不会自动降级为本机模式。')
    const app = JSON.parse(saved.token) as App
    if (app.id !== ref.id || !PROVIDERS.includes(app.id)) throw new Error('Hub 登录配置与密钥库不一致')
    service.restoreSetupProvider(providerFor(app, fetcher))
  }
  const publicOrigin = publicLoginOrigin(publicUrl)
  let code = !service.enabled && !gateway && !env.MESHONAL_AUTH_ADMINS?.trim() && !env.MESHONAL_AUTH_ALLOW?.trim() && !service.store.users.length
    && (!publicUrl || publicOrigin) ? newToken() : undefined
  let pending: Pending | undefined
  let verifying = false
  let setupBaseUrl: string | undefined
  const originOf = (request: IncomingMessage) => publicOrigin ?? (!publicUrl && local(request) ? `http://${request.headers.host}` : undefined)
  const setupCookie = (origin: string) => origin.startsWith('https:') ? '__Host-meshonal_setup' : 'meshonal_setup'
  const callback = (origin: string, id: ProviderId) => `${origin}/api/auth/callback/${id}`
  const fromFeishuEnv = (): App | undefined => {
    const clientId = env.MESHONAL_FEISHU_APP_ID?.trim(), secret = env.MESHONAL_FEISHU_APP_SECRET?.trim()
    const r = env.MESHONAL_FEISHU_REGION?.trim().toLowerCase()
    return clientId && secret ? { id: 'feishu', clientId, secret, region: r === 'intl' || r === 'lark' ? 'intl' : 'cn' } : undefined
  }
  const parse = (input: Record<string, unknown>): App => {
    const id = input.provider as ProviderId
    if (!PROVIDERS.includes(id)) throw new HttpError(400, '请选择飞书、GitHub、Google 或微信')
    if (input.reuseFeishu === true && id === 'feishu') {
      const app = fromFeishuEnv()
      if (app) return app
      throw new HttpError(409, '没有可复用的 Hub 飞书应用，请填写自己的应用凭据')
    }
    if (id === 'feishu' && input.region !== 'cn' && input.region !== 'intl') throw new HttpError(400, '请选择飞书或 Lark 区域')
    return { id, clientId: field(input, 'clientId', '应用 ID'), secret: field(input, 'secret', '应用密钥'),
      ...(id === 'feishu' ? { region: input.region as App['region'] } : {}) }
  }
  return {
    async notice(base: string) {
      setupBaseUrl = publicOrigin ?? base
      if (code) {
        process.stderr.write(`首次配置 Hub 登录：${setupBaseUrl}/login/setup\n本次启动的配置码（仅管理员使用）：${code}\n`)
        await writeSetupCodeFile(root, code, `${setupBaseUrl}/login/setup`)
      }
    },
    async close() {
      await clearSetupCodeFile(root)
    },
    async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
      const origin = originOf(request)
      const method = request.method ?? 'GET'
      const localDirect = Boolean(!publicOrigin && !publicUrl && local(request))
      if (url.pathname === PREFIX && method === 'GET') {
        response.setHeader('cache-control', 'private, no-store')
        const owner = code && origin ? await service.setupOwner() : undefined
        json(response, { available: Boolean(owner), enabled: service.enabled, providers: service.providers,
          ...(owner ? { ...(local(request) ? { owner } : {}), origin, localDirect, reuseFeishu: Boolean(fromFeishuEnv()) } : { reason: service.enabled ? 'Hub 登录已经启用' : gateway ? '此 Hub 由身份网关管理' : !origin ? '请从 Hub 指定的访问地址打开配置' : code ? '请先给一个空间登记 owner，再配置登录' : '已有账号或部署策略，须由 Hub 运维配置' }) })
        return true
      }
      if (url.pathname === CODE_PATH && method === 'POST') {
        response.setHeader('cache-control', 'private, no-store')
        if (!code || verifying) throw new HttpError(409, 'Hub 当前不在首次配置状态，请刷新页面')
        if (!localDirect || !origin || (request.headers.origin !== undefined && request.headers.origin !== origin)) {
          throw new HttpError(403, '仅纯本机直连 Hub 可直接在页面生成配置码；公网部署请在 Hub 宿主机运行 meshonal auth setup-code 或查看启动日志')
        }
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, '需要 application/json')
        const owner = await service.setupOwner()
        if (!owner) throw new HttpError(409, '请先给一个空间登记 owner，再配置登录')
        code = newToken()
        pending = undefined
        const pageUrl = `${setupBaseUrl ?? origin}/login/setup`
        await writeSetupCodeFile(root, code, pageUrl)
        process.stderr.write(`已重新生成 Hub 配置码（仅管理员使用）：${code}\n`)
        json(response, { code, origin })
        return true
      }
      if (url.pathname === PREFIX && method === 'POST') {
        response.setHeader('cache-control', 'private, no-store')
        if (!code || !origin || request.headers.origin !== origin) throw new HttpError(403, '当前来源不能配置 Hub 登录')
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, '需要 application/json')
        const input = await body(request, false, 8192)
        if (typeof input.code !== 'string' || !timingSafeEqual(Buffer.from(tokenHash(input.code)), Buffer.from(tokenHash(code)))) throw new HttpError(403, '配置码不正确，请核对当前 Hub 的启动日志')
        const owner = await service.setupOwner()
        if (!owner || verifying) throw new HttpError(409, 'Hub 不能开始新的配置，请刷新页面')
        const app = parse(input), provider = providerFor(app, fetcher)
        const state = newToken(), verifier = newToken(), nonce = newToken()
        let destination: string
        try { destination = await provider.authorizeUrl({ state, nonce, redirectUri: callback(origin, app.id), codeChallenge: createHash('sha256').update(verifier).digest('base64url') }) }
        catch { throw new HttpError(502, '无法打开授权页，请检查登录方式和网络后重试') }
        if (!code || verifying) throw new HttpError(409, '配置已变化，请刷新页面')
        pending = { app, provider, owner, origin, state, verifier, nonce, expires: Date.now() + TTL * 1000 }
        setTimeout(() => { if (pending?.state === state) pending = undefined }, TTL * 1000).unref()
        response.setHeader('set-cookie', authCookies(origin).set(setupCookie(origin), state, TTL))
        json(response, { url: destination })
        return true
      }
      const draft = pending
      if (method !== 'GET' || !draft || url.pathname !== `/api/auth/callback/${draft.app.id}` || url.searchParams.get('state') !== draft.state) return false
      const cookies = authCookies(draft.origin), key = setupCookie(draft.origin), clear = cookies.set(key, '', 0)
      const authCode = url.searchParams.get('code')
      if (origin !== draft.origin || readCookie(request, key) !== draft.state) throw new HttpError(403, '请使用发起配置的浏览器完成授权')
      pending = undefined
      if (!authCode || url.searchParams.has('error') || draft.expires <= Date.now()) {
        redirect(response, '/login/setup?result=cancelled', [clear]); return true
      }
      verifying = true
      let token: string
      try {
        const profile = await draft.provider.exchange({ code: authCode, redirectUri: callback(draft.origin, draft.app.id), codeVerifier: draft.verifier, nonce: draft.nonce })
        token = await withFileLock(join(root, '.setup'), async () => {
          await service.store.load()
          if (!await service.setupOwner()) throw new HttpError(409, '另一个配置已生效，请刷新页面')
          // 凭据库要求连接 ID 以字母或数字开头，base64url 令牌也可能以 - 或 _ 开头。
          const credential = `setup-${newToken()}`
          const entry = { ...scope, connectionId: credential }
          await vault.setPat({ ...entry, token: JSON.stringify(draft.app) })
          try { return await service.activateSetup(draft.provider, { id: draft.app.id, credential }, profile, draft.owner, request.headers['user-agent']) }
          catch (error) { await vault.revoke(entry).catch(() => undefined); throw error }
        })
      } catch {
        // 上游的错误体和本机存储错误都不回显。未能启用时不改变现有访问方式。
        redirect(response, '/login/setup?result=failed', [clear]); return true
      } finally { verifying = false }
      code = undefined
      void clearSetupCodeFile(root)
      redirect(response, '/account', [clear, cookies.set(cookies.session, token, Math.floor(service.ttlMs / 1000))])
      onEnable()
      return true
    },
  }
}
