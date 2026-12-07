import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject } from '@meshonal/core'
import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type RunningServer } from './index.js'

let server: RunningServer | undefined
let root: string | undefined
afterEach(async () => {
  await server?.close()
  if (root) await rm(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

it('网关认证不能代替目标空间成员校验，旧式无成员空间不对远程用户开放', async () => {
  root = await mkdtemp(join(tmpdir(), 'meshonal-identity-'))
  for (const [id, owner] of [['alpha', 'alice'], ['beta', 'bob'], ['legacy', '']] as const) {
    const stores = await initProject(join(root, id))
    await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({
      ...stores.config, space: { id }, members: owner ? [{ id: owner, name: owner, role: 'owner' }] : [],
    }))
  }
  vi.stubEnv('MESHONAL_IDENTITY_GATEWAY_TOKEN', 'test-gateway-token')
  server = await createServer({ spacesDir: root, port: 0 })
  const headers = { 'x-meshonal-user': 'alice', 'x-meshonal-gateway-token': 'test-gateway-token' }
  const request = (path: string, h = headers) => fetch(server!.url + path, { headers: h })
  expect((await request('/api/s/alpha/space', { ...headers, 'x-meshonal-gateway-token': 'incorrect' })).status).toBe(401)
  expect((await request('/api/s/alpha/space')).status).toBe(200)
  expect((await request('/api/s/beta/space')).status).toBe(403)
  expect((await request('/api/s/legacy/space')).status).toBe(403)
  const spaces = await (await request('/api/spaces')).json() as Array<{ id: string }>
  expect(spaces.map(space => space.id)).toEqual(['alpha'])
  expect(await (await request('/api/identity')).json()).toEqual({ mode: 'gateway', id: 'alice' })
  expect((await request('/api/identity', { 'x-meshonal-user': 'alice' } as typeof headers)).status).toBe(401)
})

it('个人设备需项目审批，仅申请人可以领取连接码、使用选定的 Agent 和读取自己的任务', async () => {
  root = await mkdtemp(join(tmpdir(), 'meshonal-personal-device-'))
  const stores = await initProject(join(root, 'alpha'))
  const members = [{ id: 'admin', name: 'Admin', role: 'owner' }, { id: 'alice', name: 'Alice', role: 'member' }, { id: 'bob', name: 'Bob', role: 'member' }, { id: 'reader', name: 'Reader', role: 'viewer' }]
  const config = { ...stores.config, space: { id: 'alpha' }, members }
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify(config))
  vi.stubEnv('MESHONAL_IDENTITY_GATEWAY_TOKEN', 'test-gateway-token')
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined)
  server = await createServer({ spacesDir: root, port: 0 })
  const path = '/api/s/alpha/space/devices'
  const call = (user: string, suffix: string, method = 'GET', input?: object) => fetch(server!.url + path + suffix, {
    method, headers: { 'x-meshonal-user': user, 'x-meshonal-gateway-token': 'test-gateway-token', 'content-type': 'application/json' }, body: input ? JSON.stringify(input) : undefined,
  })
  const registration = { displayName: 'Test Devbox', platform: 'linux', agents: ['codex'] }
  expect((await call('reader', '/personal', 'POST', registration)).status).toBe(403)
  const requested = await call('alice', '/personal', 'POST', registration)
  expect(requested.status).toBe(200)
  const { nodeId } = await requested.json() as { nodeId: string }
  const node = `/personal/${nodeId}`
  expect((await (await call('bob', '')).json()).devices).toEqual([])
  expect((await (await call('admin', '')).json()).devices).toMatchObject([{ nodeId, personal: { approved: false, mine: false } }])
  expect((await call('alice', `${node}/code`, 'POST', {})).status).toBe(409)
  expect((await call('alice', `${node}/approve`, 'POST', {})).status).toBe(403)
  expect((await call('admin', `${node}/approve`, 'POST', {})).status).toBe(200)
  expect((await call('admin', `${node}/code`, 'POST', {})).status).toBe(404)
  const issued = await call('alice', `${node}/code`, 'POST', {})
  expect(issued.headers.get('cache-control')).toBe('no-store')
  const { code } = await issued.json() as { code: string }
  const worker = (action: string, input: object, token?: string) => fetch(`${server!.url}/api/team-worker/v1/alpha/${nodeId}/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ harness: 'auto', session: 'sample', ...input }),
  })
  const { token } = await (await worker('link', { code })).json() as { token: string }
  expect(typeof token).toBe('string')
  expect((await worker('link', { code })).status).toBe(401)
  const inventory = { agents: [{ harness: 'codex', available: true }, { harness: 'claude-code', available: true }], workspaceModes: ['worktree'], maxConcurrency: 2 }
  expect((await worker('poll', { poll: 1, ...inventory }, token)).status).toBe(200)
  const listed = (await (await call('alice', '')).json()).devices
  expect(listed).toMatchObject([{ nodeId, personal: { mine: true } }])
  expect(listed[0].agents.map((agent: { harness: string }) => agent.harness)).toEqual(['codex'])
  expect((await (await call('admin', '')).json()).devices[0].agents).toBeUndefined()
  expect((await call('alice', `${node}/jobs`, 'POST', { harness: 'claude-code', prompt: 'read status' })).status).toBe(404)
  expect((await call('bob', `${node}/jobs`, 'POST', { harness: 'codex', prompt: 'read status' })).status).toBe(404)
  const dispatched = await call('alice', `${node}/jobs`, 'POST', { harness: 'codex', prompt: 'read status' })
  expect(dispatched.status).toBe(200)
  const { id } = await dispatched.json() as { id: string }
  const claim = (await (await worker('poll', { poll: 2, ...inventory }, token)).json()).job
  expect(claim).toMatchObject({ id, harness: 'codex', workspace: 'worktree' })
  expect((await worker('finish', { id, claimId: claim.claimId, status: 'succeeded', result: 'fixture result' }, token)).status).toBe(200)
  expect(await (await call('alice', '/personal/jobs')).json()).toMatchObject([{ id, status: 'succeeded', result: 'fixture result' }])
  expect(await (await call('bob', '/personal/jobs')).json()).toEqual([])
  expect((await call('bob', node, 'DELETE', {})).status).toBe(404)
  const queued = await (await call('alice', `${node}/jobs`, 'POST', { harness: 'codex', prompt: 'second request' })).json()
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...config, members: members.map(m => m.id === 'alice' ? { ...m, role: 'viewer' } : m) }))
  expect((await worker('poll', { poll: 3, ...inventory }, token)).status).toBe(403)
  expect((await call('alice', '/personal/jobs')).status).toBe(403)
  expect((await call('admin', node, 'DELETE', {})).status).toBe(200)
  expect((await worker('poll', { poll: 3, ...inventory }, token)).status).toBe(401)
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify(config))
  expect(await (await call('alice', '/personal/jobs')).json()).toMatchObject([{ id, status: 'succeeded' }, { id: queued.id, status: 'failed' }])
})
