import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject } from '@meshonal/core'
import { createServer, type RunningServer } from '@meshonal/server'
import { afterEach, expect, it, vi } from 'vitest'
import { main } from '../index.js'

let server: RunningServer | undefined
let dir: string | undefined

afterEach(async () => {
  await server?.close()
  if (dir) await rm(dir, { recursive: true, force: true })
  server = undefined
  dir = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('meshonal auth setup-code 可读取本机或公网 Hub 配置码，也支持本机 --rotate 重新生成', async () => {
  for (const key of Object.keys(process.env)) if (/^MESHONAL_AUTH_|^MESHONAL_(PUBLIC_URL|IDENTITY_GATEWAY_TOKEN|VAULT_MASTER_KEY)$/.test(key)) vi.stubEnv(key, undefined)
  dir = await mkdtemp(join(tmpdir(), 'meshonal-cli-auth-'))
  const projectDir = join(dir, 'alpha')
  const stores = await initProject(projectDir)
  await writeFile(join(projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members: [{ id: 'local-owner', name: 'Owner', role: 'owner' }] }))
  vi.stubEnv('MESHONAL_VAULT_DIR', join(dir, 'vault'))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

  server = await createServer({ projectDir, port: 0 })
  const out: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true })

  expect(await main(['auth', 'setup-code', '--project', projectDir, '--json'])).toBe(0)
  const first = JSON.parse(out.join('')) as { code: string; url: string }
  expect(first.code).toMatch(/^[\w-]{43}$/)
  expect(first.url).toBe(`${server.url}/login/setup`)

  out.length = 0
  expect(await main(['auth', 'setup-code', '--hub', server.url, '--rotate', '--json'])).toBe(0)
  const rotated = JSON.parse(out.join('')) as { code: string; url: string }
  expect(rotated.code).toMatch(/^[\w-]{43}$/)
  expect(rotated.code).not.toBe(first.code)
}, 15_000)
