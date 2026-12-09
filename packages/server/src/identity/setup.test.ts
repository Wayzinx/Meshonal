import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject } from '@meshonal/core'
import { afterEach, expect, it, vi } from 'vitest'
import { createServer, readSetupCodeFile, type RunningServer } from '../index.js'
import * as identityStore from './store.js'

let server: RunningServer | undefined
let dir: string | undefined
afterEach(async () => {
  await server?.close()
  if (dir) await rm(dir, { recursive: true, force: true })
  server = undefined; dir = undefined
  vi.unstubAllEnvs(); vi.restoreAllMocks()
})

it('网页首次配置：需要运维配置码及同源，只有 OAuth 成功才原子认领 owner 并启用；重启仍有效', async () => {
  const randomToken = identityStore.newToken
  vi.spyOn(identityStore, 'newToken').mockImplementation(() => `_${randomToken().slice(1)}`)
  for (const key of Object.keys(process.env)) if (/^MESHONAL_AUTH_|^MESHONAL_(PUBLIC_URL|IDENTITY_GATEWAY_TOKEN|VAULT_MASTER_KEY)$/.test(key)) vi.stubEnv(key, undefined)
  dir = await mkdtemp(join(tmpdir(), 'meshonal-login-setup-'))
  const projectDir = join(dir, 'alpha')
  const stores = await initProject(projectDir)
  const config = join(projectDir, 'meshonal.config.json')
  const updateOwner = (id: string) => writeFile(config, JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members: [{ id, name: 'Original Owner', role: 'owner' }] }))
  await updateOwner('local-owner')
  vi.stubEnv('MESHONAL_VAULT_DIR', join(dir, 'vault'))
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const secret = 'synthetic-app-secret'
  const authFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith('/access_token')) {
      const form = JSON.parse(String(init!.body)) as { code: string; client_secret: string; code_verifier: string }
      expect(form.client_secret).toBe(secret)
      expect(form.code_verifier).toMatch(/^[a-z0-9_-]{43}$/i)
      return Response.json(form.code === 'valid' ? { access_token: 'provider-token' } : { error: `bad code ${secret}` })
    }
    return Response.json(path === '/user' ? { id: 42, login: 'verified', name: 'Verified Owner' } : [])
  })
  const start = () => createServer({ projectDir, port: 0, authFetch: authFetch as unknown as typeof fetch })
  server = await start()
  const code = stderr.mock.calls.map(args => String(args[0])).join('').match(/本次启动的配置码（仅管理员使用）：([\w-]{43})/)?.[1]!
  expect(code).toBeTypeOf('string')
  const call = (path: string, init: RequestInit = {}) => fetch(server!.url + path, { redirect: 'manual', ...init })
  const post = (input: object, headers?: Record<string, string>) => call('/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json', origin: server!.url, ...headers }, body: JSON.stringify(input) })
  const mode = () => call('/api/identity').then(r => r.json())
  const setup = await (await call('/api/auth/setup')).text()
  expect(JSON.parse(setup)).toMatchObject({ available: true, enabled: false, owner: { memberId: 'local-owner' } })
  expect(setup).not.toContain(code)
  expect(await mode()).toMatchObject({ mode: 'local' })
  const form = { provider: 'github', clientId: 'test-app', secret, code }
  expect((await post({ ...form, code: 'wrong' })).status).toBe(403)
  expect((await post(form, { origin: 'https://untrusted.example' })).status).toBe(403)
  expect((await post(form, { 'x-forwarded-for': '192.0.2.5' })).status).toBe(403)
  expect((await post({ ...form, provider: 'oidc' })).status).toBe(400)
  const draft = async () => {
    const res = await post(form)
    expect(res.status).toBe(200)
    const { url } = await res.json() as { url: string }
    const next = new URL(url), callback = new URL(next.searchParams.get('redirect_uri')!)
    expect(callback.href).toBe(`${server!.url}/api/auth/callback/github`)
    expect(url).not.toContain(secret)
    expect(url).not.toContain(code)
    const state = next.searchParams.get('state')!
    const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!
    return { path: `${callback.pathname}?state=${state}`, cookie }
  }
  const cancelled = await draft()
  expect((await call(cancelled.path + '&code=valid')).status).toBe(403)
  expect((await call(cancelled.path + '&error=access_denied', { headers: { cookie: cancelled.cookie } })).headers.get('location')).toBe('/login/setup?result=cancelled')
  expect(await mode()).toMatchObject({ mode: 'local' })
  const bad = await draft()
  expect((await call(bad.path + '&code=bad', { headers: { cookie: bad.cookie } })).headers.get('location')).toBe('/login/setup?result=failed')
  expect(await mode()).toMatchObject({ mode: 'local' })
  const changed = await draft()
  await updateOwner('replacement')
  expect((await call(changed.path + '&code=valid', { headers: { cookie: changed.cookie } })).headers.get('location')).toBe('/login/setup?result=failed')
  expect(await mode()).toMatchObject({ mode: 'local' })
  await updateOwner('local-owner')
  const approved = await draft()
  const result = await call(approved.path + '&code=valid', { headers: { cookie: approved.cookie } })
  expect(result.headers.get('location')).toBe('/account')
  const session = result.headers.getSetCookie().find(item => item.startsWith('meshonal_session='))!.split(';')[0]!
  expect((await call('/api/space')).status).toBe(401)
  expect(await (await call('/api/identity', { headers: { cookie: session, 'x-meshonal-user': 'fake' } })).json()).toMatchObject({ mode: 'gateway', id: 'local-owner', account: { admin: true, name: 'Verified Owner' } })
  expect((await post(form)).status).toBe(403)
  const state = await readFile(join(stores.meshonalDir, 'runs', '.identity', 'identity.json'), 'utf8')
  expect(state).not.toContain(secret)
  expect(state).not.toContain(code)
  expect(state).not.toContain(session.split('=')[1])
  expect(JSON.parse(state)).toMatchObject({ setupProvider: { id: 'github' }, users: [{ id: 'local-owner', admin: true }] })
  await server.close(); server = await start()
  expect(await (await call('/api/auth/config')).json()).toMatchObject({ enabled: true, providers: [{ id: 'github' }] })
  expect((await call('/api/space', { headers: { cookie: session } })).status).toBe(200)
  const again = await call('/api/auth/login/github')
  const state2 = new URL(again.headers.get('location')!).searchParams.get('state')
  const cookie2 = again.headers.getSetCookie().find(row => row.startsWith('meshonal_login='))!.split(';')[0]!
  expect((await call(`/api/auth/callback/github?code=valid&state=${state2}`, { headers: { cookie: cookie2 } })).headers.getSetCookie().some(row => row.startsWith('meshonal_session='))).toBe(true)
}, 15_000)

it('纯本机 Hub 可在页面按需生成新配置码并写私有 0600 文件；公网部署拒绝网页自生成，关闭时清理文件', async () => {
  for (const key of Object.keys(process.env)) if (/^MESHONAL_AUTH_|^MESHONAL_(PUBLIC_URL|IDENTITY_GATEWAY_TOKEN|VAULT_MASTER_KEY)$/.test(key)) vi.stubEnv(key, undefined)
  dir = await mkdtemp(join(tmpdir(), 'meshonal-login-setup-code-'))
  const projectDir = join(dir, 'alpha')
  const stores = await initProject(projectDir)
  await writeFile(join(projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members: [{ id: 'local-owner', name: 'Owner', role: 'owner' }] }))
  vi.stubEnv('MESHONAL_VAULT_DIR', join(dir, 'vault'))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const identityRoot = join(stores.meshonalDir, 'runs', '.identity')

  // 1) 纯本机直连：支持 POST /api/auth/setup/code，拒绝跨源与反代头
  server = await createServer({ projectDir, port: 0 })
  const info = await (await fetch(`${server.url}/api/auth/setup`)).json() as { available: boolean; localDirect: boolean }
  expect(info).toMatchObject({ available: true, localDirect: true })
  const initialSaved = await readSetupCodeFile(identityRoot)
  expect(initialSaved?.code).toMatch(/^[\w-]{43}$/)

  expect((await fetch(`${server.url}/api/auth/setup/code`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' })).status).toBe(403)
  expect((await fetch(`${server.url}/api/auth/setup/code`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.url, 'x-forwarded-for': '203.0.113.1' }, body: '{}' })).status).toBe(403)
  const rotatedRes = await fetch(`${server.url}/api/auth/setup/code`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.url }, body: '{}' })
  expect(rotatedRes.status).toBe(200)
  const rotated = await rotatedRes.json() as { code: string; origin: string }
  expect(rotated.code).not.toBe(initialSaved!.code)
  expect((await readSetupCodeFile(identityRoot))?.code).toBe(rotated.code)
  // 旧启动码立即失效
  expect((await fetch(`${server.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.url },
    body: JSON.stringify({ provider: 'github', clientId: 'a', secret: 'b', code: initialSaved!.code }),
  })).status).toBe(403)
  await server.close()
  expect(await readSetupCodeFile(identityRoot)).toBeUndefined()

  // 2) 公网部署（配置了 MESHONAL_PUBLIC_URL）：禁止网页自生成，但宿主机私有文件可供 CLI 读取
  vi.stubEnv('MESHONAL_PUBLIC_URL', 'https://hub.example.com')
  server = await createServer({ projectDir, port: 0 })
  const pubInfo = await (await fetch(`${server.url}/api/auth/setup`)).json() as { available: boolean; localDirect: boolean }
  expect(pubInfo).toMatchObject({ available: true, localDirect: false })
  expect((await fetch(`${server.url}/api/auth/setup/code`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://hub.example.com' }, body: '{}' })).status).toBe(403)
  expect((await readSetupCodeFile(identityRoot))?.url).toBe('https://hub.example.com/login/setup')
}, 15_000)
