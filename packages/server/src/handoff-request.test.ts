import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FsWorkspaceStore, initProject, type RequirementCreateResponse } from '@meshonal/core'
import { expect, it, vi } from 'vitest'
import { createServer, type RunningServer } from './index.js'
import { handoffRequest } from './handoff-request.js'

const key = 'test-handoff-request-0123'

it('同一交接并发和重启后都只建一个需求，归属不同的用户独立去重', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-submit-'))
  let server: RunningServer | undefined
  try {
    const stores = await initProject(join(root, 'shop'), { layout: 'space' })
    const members = [{ id: 'alice', name: 'Alice', role: 'owner' }, { id: 'bob', name: 'Bob', role: 'member' }]
    await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'shop' }, members }))
    const start = () => createServer({ spacesDir: root, port: 0 })
    server = await start()
    const submit = (user = 'alice', title = '测试交接', requestId = key) => fetch(server!.url + '/api/s/shop/requirements', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-meshonal-user': user, 'idempotency-key': requestId },
      body: JSON.stringify({ title, start: false, description: '请核对附件', attachments: [{ name: 'notes.txt', content: '独立文件' }] }),
    })
    const getId = async (response: Response) => {
      expect(response.status).toBe(200)
      return ((await response.json()) as RequirementCreateResponse).requirement.id
    }
    const ids = await Promise.all([submit().then(getId), submit().then(getId), submit().then(getId)])
    expect(new Set(ids).size).toBe(1)
    expect((await submit('alice', '内容发生变化')).status).toBe(409)
    expect((await submit('alice', '测试交接', 'too-short')).status).toBe(400)
    await server.close()
    server = await start()
    expect(await getId(await submit())).toBe(ids[0])
    expect(await getId(await submit('bob'))).not.toBe(ids[0])
    const dir = join(stores.meshonalDir, 'handoff-requests')
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
    expect(files).toHaveLength(2)
    const stored = await readFile(join(dir, files[0]!), 'utf8')
    expect(stored).not.toMatch(/测试交接|独立文件|请核对附件|test-handoff-request/)
    expect(await stores.workspaces.listRequirements()).toHaveLength(2)
    const firstId = ids[0]!
    await new FsWorkspaceStore(stores.meshonalDir, stores.paths.requirements, stores.chat).deleteRequirement(firstId)
    expect((await submit()).status).toBe(409)
    await stores.workspaces.createRequirement({ id: firstId, title: '复用编号的新需求' })
    const stale = await submit()
    expect(stale.status).toBe(409)
    expect(await stale.text()).not.toContain('复用编号的新需求')
    expect(await stores.workspaces.listRequirements()).toHaveLength(2)
  } finally {
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

it('中断后结果未知时不重复派工', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-handoff-'))
  try {
    const interrupted = vi.fn(async (): Promise<{ id: string }> => { throw new Error('结果未知') })
    const run = () => handoffRequest(root, 'me', 'thread', key, { text: 'run' }, interrupted, (v) => v, async (v) => v)
    await expect(run()).rejects.toThrow('结果未知')
    await expect(run()).rejects.toThrow('核对会话或需求列表')
    expect(interrupted).toHaveBeenCalledOnce()
  } finally { await rm(root, { recursive: true, force: true }) }
})
