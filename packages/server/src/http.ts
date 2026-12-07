import { QualityConflictError, RewindConflictError, requireRole, type SpaceMember } from '@meshonal/core'
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { assertArtifactPath, assertNodeId, assertRequirementId, assertRunId, type Actor, type ProjectStores, type Viewer } from '@meshonal/core'
import { sendBody } from './static.js'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function json(response: ServerResponse, value: unknown, status = 200): void {
  sendBody(response, status, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify(value) ?? '')
}

export function fail(response: ServerResponse, error: unknown): void {
  if (error instanceof QualityConflictError || error instanceof RewindConflictError) error = new HttpError(409, error.message)
  if (response.headersSent) { response.destroy(); return }
  // 500 只回一句"服务器内部错误"，原因必须留在服务日志里，否则页面打不开时无从排查。
  if (!(error instanceof HttpError)) console.error('请求处理失败：', error)
  json(response, { error: error instanceof HttpError ? error.message : '服务器内部错误' }, error instanceof HttpError ? error.status : 500)
}

export function decode(value: string): string {
  try { return decodeURIComponent(value) } catch { throw new HttpError(400, 'URL 编码不合法') }
}

function validated(value: unknown, validate: (value: string) => string): string {
  if (typeof value !== 'string') throw new HttpError(400, '必须提供字符串路径或 ID')
  try { return validate(value) } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error))
  }
}

export const safeId = (value: string): string => validated(value, assertRequirementId)
export const runId = (value: string): string => validated(value, assertRunId)
export const relativePath = (value: unknown): string => validated(value, assertNodeId)

export const artifactPath = (value: unknown): string => validated(value, assertArtifactPath)

export function integer(value: string | null, name: string, min = 0): number | undefined {
  if (value === null) return undefined
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min) throw new HttpError(400, `${name} 不合法`)
  return Number(value)
}

export function text(value: unknown, name: string, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim())) throw new HttpError(400, `${name} 必须是${empty ? '' : '非空'}字符串`)
  return value
}

export async function jsonBody(request: IncomingMessage, allowEmpty = false, limit = 8 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > limit) throw new HttpError(400, '请求体过大')
    chunks.push(buffer)
  }
  if (allowEmpty && length === 0) return {}
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(400, '请求体必须是合法 JSON') }
  return value
}

export async function body(request: IncomingMessage, allowEmpty = false, limit = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const value = await jsonBody(request, allowEmpty, limit)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '请求体必须是对象')
  return value as Record<string, unknown>
}

/** 内置登录（docs/design/44）或手机 Bearer 会话（docs/design/47）验证过的用户；有它时忽略请求自带的 x-meshonal-user。 */
const sessionUsers = new WeakMap<IncomingMessage, string>()
/** 本机无成员表模式下由本机配对签发的手机会话：同样屏蔽 x-meshonal-user，同时允许按本机缺省身份访问。 */
const localDefaultMobile = new WeakSet<IncomingMessage>()

/** 远程部署由身份网关验证成员并设置 x-meshonal-user，或由内置登录 / 手机会话确定。 */
export function requestUser(request: IncomingMessage): string | undefined {
  const session = sessionUsers.get(request)
  if (session) return session
  if (localDefaultMobile.has(request)) return undefined
  const value = request.headers['x-meshonal-user']
  return (Array.isArray(value) ? value[0] : value)?.trim() || undefined
}

const firstOwner = (stores?: Pick<ProjectStores, 'config'>) => stores?.config.members?.find((member) => member.role === 'owner' && member.id !== 'web')?.id

const loopback = (host: string | undefined): boolean => host === '::1' || host === '127.0.0.1' || host === '::ffff:127.0.0.1'

export function localRequest(request: IncomingMessage): boolean {
  return loopback(request.socket?.remoteAddress)
    && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? '')
    && !Object.keys(request.headers).some(name => name === 'forwarded' || name === 'via' || name === 'x-real-ip' || name.startsWith('x-forwarded-'))
}

const gatewayRequests = new WeakSet<IncomingMessage>()

/**
 * login 为 undefined 表示没启用内置登录；启用后回环访问也必须登录（隧道、反代常从本机转发，
 * 不能凭"来自 127.0.0.1"就当作本机主人）。mobile 为已验证的手机 Bearer 会话。
 */
export function assertApiIdentity(
  request: IncomingMessage,
  host: string,
  gatewayToken?: string,
  login?: { user?: string },
  mobile?: { user: string; localDefault?: boolean },
): void {
  if (mobile) {
    if (mobile.localDefault) {
      localDefaultMobile.add(request)
    } else {
      sessionUsers.set(request, mobile.user)
      gatewayRequests.add(request)
    }
    return
  }
  if (login?.user) {
    sessionUsers.set(request, login.user)
    gatewayRequests.add(request)
    return
  }
  if (!gatewayToken && !login && (loopback(host) || host === 'localhost') && localRequest(request)) return
  const supplied = request.headers['x-meshonal-gateway-token']
  const user = requestUser(request)
  if (gatewayToken && typeof supplied === 'string' && Buffer.byteLength(supplied) === Buffer.byteLength(gatewayToken)
    && timingSafeEqual(Buffer.from(supplied), Buffer.from(gatewayToken)) && user && user !== 'web'
    && /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,159}$/.test(user)
    && request.headersDistinct['x-meshonal-user']?.length === 1) {
    gatewayRequests.add(request)
    return
  }
  throw new HttpError(401, login ? '请先登录' : '远程控制台需要受信任身份网关')
}

export function requireExplicitMembership(request: IncomingMessage): boolean {
  return gatewayRequests.has(request)
}

function localOwner(request: IncomingMessage, stores?: Pick<ProjectStores, 'config'>): string | undefined {
  return localRequest(request) ? firstOwner(stores) : undefined
}

export function actor(request: IncomingMessage, stores?: Pick<ProjectStores, 'config'>): Actor {
  return { type: 'human', id: requestUser(request) || localOwner(request, stores) || 'web' }
}

/**
 * 全局接口（/api/spaces…）的操作者：请求头给了身份就是那个人；没给时返回函数，按被操作的空间推断，
 * 和空间内接口没选身份时取第一个 owner 一致（space 不给时用缺省空间）。推断不出时为 undefined，不冒充成员。
 */
export function globalActor(request: IncomingMessage, fallback?: ProjectStores): Actor | ((space?: Pick<ProjectStores, 'config'>) => Actor | undefined) {
  if (requireExplicitMembership(request)) return (space) => {
    const by = actor(request)
    return by.type === 'human' && space?.config.members?.some(member => member.id === by.id) ? by : undefined
  }
  if (requestUser(request)) return actor(request)
  return (space) => {
    const id = localOwner(request, space ?? fallback)
    return id ? { type: 'human', id } : undefined
  }
}

export function viewer(request: IncomingMessage, stores: ProjectStores): Viewer {
  const id = (actor(request, stores) as Extract<Actor, { type: 'human' }>).id
  const explicit = requireExplicitMembership(request) || Boolean(stores.config.members?.length)
  const member = explicit ? stores.config.members?.find((member) => member.id === id && member.id !== 'web')
    : id === 'web' && requestUser(request) ? undefined : { id, name: id, role: 'owner' as const }
  return { id, name: member?.name ?? id, member }
}

/** 权限不足时说清楚：做什么需要哪个角色，你是谁、现在是什么角色（不写路由路径或命令名）。 */
export function roleDenied(stores: Pick<ProjectStores, 'config'>, by: Actor, minRole: SpaceMember['role'], what: string, where = '本空间'): HttpError {
  const id = by.type === 'human' ? by.id : by.type === 'agent' ? by.role : by.id
  const role = stores.config.members?.find((member) => member.id === id)?.role
  return new HttpError(403, `权限不足：${what}需要 ${minRole} 或更高角色，你（${id}）${role ? `在${where}是 ${role}${role === 'viewer' ? '（只读）' : ''}` : `不是${where}的成员`}`)
}

export function authorize(request: IncomingMessage, stores: ProjectStores, minRole: SpaceMember['role'] = 'member', what = '修改'): void {
  const by = actor(request, stores)
  // 没配置成员的旧式本地项目保持开放；有成员表时匿名身份没有权限。显式 web 由写请求入口统一拒绝。
  if (by.type === 'human' && by.id === 'web' && (stores.config.members?.length || requestUser(request))) throw new HttpError(403, '匿名身份 web 不能修改空间，请选择真实成员身份')
  if (requireExplicitMembership(request) && !viewer(request, stores).member) throw roleDenied(stores, by, minRole, what)
  try { requireRole(stores, by, minRole, what) } catch { throw roleDenied(stores, by, minRole, what) }
}

type RouteRole = 'member' | 'maintainer' | 'owner'
const routeRoles = new WeakMap<object, { role: RouteRole; what: string }>()

/**
 * 路由声明自己需要的角色：处理前先校验；index.ts 的写操作兜底校验也按它报错，
 * 否则 viewer 改成员会先被兜底的 member 拦下，看到"需要 member"，升级后才发现其实要 owner。
 */
export function requires<C extends { request: IncomingMessage; stores: ProjectStores }, R>(role: RouteRole, what: string, handler: (context: C) => R): (context: C) => R {
  const guarded = (context: C) => { authorize(context.request, context.stores, role, what); return handler(context) }
  routeRoles.set(guarded, { role, what })
  return guarded
}

export const routeRole = (handler: object) => routeRoles.get(handler)

export function validateWriteRequest(request: IncomingMessage): void {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method ?? '')) return
  if (requestUser(request) === 'web') throw new HttpError(403, '匿名身份 web 不能执行写操作，请选择真实成员身份')
  const origin = request.headers.origin
  const sameOrigin = `http://${request.headers.host}`
  if (origin && origin !== sameOrigin && origin !== `https://${request.headers.host}` && origin !== 'http://localhost:5173') throw new HttpError(403, '请求来源不允许')
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new HttpError(415, '写请求必须使用 application/json')
}
