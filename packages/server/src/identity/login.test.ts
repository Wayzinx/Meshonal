import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject } from '@meshonal/core'
import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type RunningServer } from '../index.js'

let server: RunningServer | undefined
let root: string | undefined
afterEach(async () => {
  await server?.close()
  if (root) await rm(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** 假 GitHub：授权码就是 GitHub 用户名 */
const users: Record<string, { id: number; email?: string }> = { alice: { id: 1, email: 'alice@corp.com' }, eve: { id: 5 } }
const github = (async (input: string | URL) => {
  const url = new URL(String(input))
  const body = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
  if (url.pathname === '/login/oauth/access_token') return body({ access_token: 'token' })
  if (url.pathname === '/user') return body({ id: users[lastCode]!.id, login: lastCode, name: lastCode })
  if (url.pathname === '/user/emails') return body(users[lastCode]!.email ? [{ email: users[lastCode]!.email, verified: true, primary: true }] : [])
  return new Response('{}', { status: 404 })
}) as typeof fetch
let lastCode = ''

it('启用登录后回环也要登录；会话决定身份，浏览器自报的身份头无效；邀请链接认领成员；退出后失效', async () => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  root = await mkdtemp(join(tmpdir(), 'meshonal-login-'))
  const stores = await initProject(join(root, 'alpha'))
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members: [
    { id: 'alice', name: 'Alice', role: 'owner', email: 'alice@corp.com' }, { id: 'bob', name: 'Bob', role: 'member' },
  ] }))
  await initProject(join(root, 'unassigned'), { name: 'Unassigned' })
  vi.stubEnv('MESHONAL_IDENTITY_GATEWAY_TOKEN', undefined)
  vi.stubEnv('MESHONAL_PUBLIC_URL', undefined)
  vi.stubEnv('MESHONAL_AUTH_GITHUB_CLIENT_ID', 'gh-id')
  vi.stubEnv('MESHONAL_AUTH_GITHUB_CLIENT_SECRET', 'gh-secret')
  server = await createServer({ spacesDir: root, port: 0, authFetch: github })
  const base = server.url
  const call = (path: string, init: RequestInit & { cookie?: string } = {}) =>
    fetch(base + path, { redirect: 'manual', ...init, headers: { ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers as Record<string, string> } })
  const cookieOf = (response: Response, name: string) => response.headers.getSetCookie().find(item => item.startsWith(`${name}=`))?.split(';')[0]

  expect((await call('/api/s/alpha/space')).status).toBe(401)
  expect((await call('/api/s/alpha/space', { headers: { 'x-meshonal-user': 'alice' } })).status).toBe(401)
  expect(await (await call('/api/auth/config')).json()).toEqual({ enabled: true, providers: [{ id: 'github', label: 'GitHub', kind: 'github' }], bootstrap: true })

  const login = async (who: string, query = '') => {
    const started = await call(`/api/auth/login/github?next=${encodeURIComponent('/s/alpha')}${query}`)
    expect(started.status).toBe(302)
    const authorize = new URL(started.headers.get('location')!)
    expect(authorize.origin + authorize.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${base}/api/auth/callback/github`)
    lastCode = who
    return call(`/api/auth/callback/github?code=${who}&state=${authorize.searchParams.get('state')}`, { cookie: cookieOf(started, 'meshonal_login') })
  }

  // 不是从这个浏览器发起的回调（没有 state cookie）
  const started = await call('/api/auth/login/github')
  const forged = await call(`/api/auth/callback/github?code=alice&state=${new URL(started.headers.get('location')!).searchParams.get('state')}`)
  expect(forged.headers.get('location')).toMatch(/^\/login\?error=state_invalid/)

  const done = await login('alice')
  expect(done.headers.get('location')).toBe('/s/alpha')
  const session = cookieOf(done, 'meshonal_session')!
  expect(done.headers.getSetCookie().find(item => item.startsWith('meshonal_session='))).toMatch(/HttpOnly; SameSite=Lax/)
  expect(await (await call('/api/identity', { cookie: session, headers: { 'x-meshonal-user': 'bob' } })).json())
    .toMatchObject({ mode: 'gateway', id: 'alice', account: { id: 'alice', name: 'alice', email: 'alice@corp.com' } })
  expect((await call('/api/s/alpha/space', { cookie: session })).status).toBe(200)
  const unassigned = await call('/api/steward/find?q=Unassigned&types=space', { cookie: session })
  expect(unassigned.status).toBe(200)
  expect(await unassigned.json()).toMatchObject({ items: [] })

  // 没有邮箱确证、也没被邀请的人
  expect((await login('eve')).headers.get('location')).toMatch(/^\/login\?error=not_invited/)
  const json = { 'content-type': 'application/json' }
  const invite = await call('/api/auth/invites', { method: 'POST', cookie: session, headers: json, body: JSON.stringify({ spaceId: 'alpha', memberId: 'bob' }) })
  expect(invite.status).toBe(200)
  const { url } = await invite.json() as { url: string }
  expect(url).toMatch(new RegExp(`^${base}/login\\?invite=`))
  const claimed = await login('eve', `&invite=${new URL(url).searchParams.get('invite')}`)
  const eve = cookieOf(claimed, 'meshonal_session')!
  expect((await (await call('/api/identity', { cookie: eve })).json() as { id: string }).id).toBe('bob')
  // bob 是 member，不能生成邀请
  expect((await call('/api/auth/invites', { method: 'POST', cookie: eve, headers: json, body: JSON.stringify({ spaceId: 'alpha', memberId: 'alice' }) })).status).toBe(403)

  expect((await call('/api/auth/logout', { method: 'POST', cookie: session, headers: { ...json, origin: 'https://evil.example' }, body: '{}' })).status).toBe(403)
  const out = await call('/api/auth/logout', { method: 'POST', cookie: session, headers: json, body: '{}' })
  expect(out.headers.getSetCookie()[0]).toMatch(/^meshonal_session=; .*Max-Age=0/)
  expect((await call('/api/s/alpha/space', { cookie: session })).status).toBe(401)
})
