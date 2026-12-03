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
  root = await mkdtemp(join(tmpdir(), 'takt-identity-'))
  for (const [id, owner] of [['alpha', 'alice'], ['beta', 'bob'], ['legacy', '']] as const) {
    const stores = await initProject(join(root, id))
    await writeFile(join(stores.projectDir, 'takt.config.json'), JSON.stringify({
      ...stores.config, space: { id }, members: owner ? [{ id: owner, name: owner, role: 'owner' }] : [],
    }))
  }
  vi.stubEnv('TAKT_IDENTITY_GATEWAY_TOKEN', 'test-gateway-token')
  server = await createServer({ spacesDir: root, port: 0 })
  const headers = { 'x-takt-user': 'alice', 'x-takt-gateway-token': 'test-gateway-token' }
  const request = (path: string, h = headers) => fetch(server!.url + path, { headers: h })
  expect((await request('/api/s/alpha/space', { ...headers, 'x-takt-gateway-token': 'incorrect' })).status).toBe(401)
  expect((await request('/api/s/alpha/space')).status).toBe(200)
  expect((await request('/api/s/beta/space')).status).toBe(403)
  expect((await request('/api/s/legacy/space')).status).toBe(403)
  const spaces = await (await request('/api/spaces')).json() as Array<{ id: string }>
  expect(spaces.map(space => space.id)).toEqual(['alpha'])
})
