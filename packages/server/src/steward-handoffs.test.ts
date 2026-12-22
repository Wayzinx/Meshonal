import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject, StewardStore, type StewardMessage } from '@meshonal/core'
import { afterEach, expect, it } from 'vitest'
import { createServer, type RunningServer } from './index.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const release of cleanup.splice(0).reverse()) await release() })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-steward-handoffs-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const project = await initProject(join(root, 'shop'), { layout: 'space' })
  const access = async (allowed: boolean) => {
    const members = [{ id: 'bob', name: 'Bob', role: 'owner' }]
    if (allowed) members.push({ id: 'alice', name: 'Alice', role: 'viewer' })
    await writeFile(join(project.projectDir, 'meshonal.config.json'), JSON.stringify({ ...project.config, space: { id: 'shop' }, members }))
  }
  await access(true)
  const requirement = await project.workspaces.createRequirement({ title: '只公开需求正文', owner: 'bob' })
  const account = (user: string) => new StewardStore(join(root, '.steward', user))
  const alice = account('alice')
  async function seed(store: StewardStore, label: string) {
    const at = new Date().toISOString()
    const thread = await store.createThread('私人标题', at)
    const row: StewardMessage = { id: label, threadId: thread.id, role: 'steward', status: 'done', text: '私人内容', at }
    await store.saveMessage(row)
    return row
  }
  const a = await seed(alice, 'reply-a')
  const b = await seed(alice, 'reply-b')
  const c = await seed(alice, 'reply-c')
  const other = await seed(account('bob'), 'reply-bob')
  const start = () => createServer({ spacesDir: root, port: 0 })
  let server: RunningServer = await start()
  cleanup.push(() => server.close())
  async function restart() {
    await server.close()
    server = await start()
  }
  const call = async (path: string, input?: object, user = 'alice', method = input ? 'POST' : 'GET') => {
    const response = await fetch(server.url + '/api' + path, {
      method, headers: { 'x-meshonal-user': user, 'content-type': 'application/json' },
      body: input && JSON.stringify(input),
    })
    const data = response.status === 204 ? undefined : await response.json()
    return { status: response.status, data, cache: response.headers.get('cache-control') }
  }
  const path = (id: string) => `/steward/threads/${id}/handoffs`
  const request = (id: string, input?: object, user?: string) => call(path(id), input, user)
  const remove = (id: string) => call(`/steward/threads/${id}`, undefined, 'alice', 'DELETE')
  const link = { message: a.id, to: b.threadId }
  const team = { message: a.id, space: 'shop', requirement: requirement.id }
  return { a, b, c, other, alice, access, restart, path, call, request, remove, link, team }
}

it('并发保存两种交接只各写一次，重启后仍能从两端查看，不给团队写反向链接', async () => {
  const { a, b, c, alice, request, call, link, team, restart } = await fixture()
  const [origin, ...retries] = await Promise.all(Array.from({ length: 5 }, () => request(a.threadId, link)))
  expect(origin).toMatchObject({ status: 200, cache: 'private, no-store' })
  const first = origin!.data.item
  expect(first).toEqual({ from: a.threadId, ...link, createdAt: expect.any(String) })
  for (const retry of retries) expect(retry).toEqual(origin)
  const saved = await request(a.threadId, team)
  expect(saved.status).toBe(200)
  const second = saved.data.item
  expect(second).toEqual({ from: a.threadId, ...team, createdAt: expect.any(String) })
  expect(await alice.read('handoffs.json')).toEqual([second, first])
  await restart()
  expect(await request(a.threadId)).toMatchObject({ status: 200, cache: 'private, no-store', data: { items: [second, first] } })
  expect((await request(b.threadId)).data).toEqual({ items: [first] })
  expect((await request(c.threadId)).data).toEqual({ items: [] })
  expect(await request(a.threadId, team)).toEqual(saved)
  const shared = await call(`/s/shop/requirements/${team.requirement}`, undefined, 'bob')
  expect(shared.status).toBe(200)
  expect(JSON.stringify(shared.data)).not.toContain(a.threadId)
  expect(JSON.stringify(shared.data)).not.toContain(a.id)
})

it('拒绝他人的来源、他人的目标、共享会话入口、拼接参数及错误消息', async () => {
  const { a, b, other, alice, path, request, call, link, team } = await fixture()
  expect((await request(a.threadId, undefined, 'bob')).status).toBe(404)
  expect((await request(a.threadId, link, 'bob')).status).toBe(404)
  expect((await request(a.threadId, { ...link, to: other.threadId })).status).toBe(404)
  expect((await request(a.threadId, { ...link, message: b.id })).status).toBe(404)
  expect((await request(a.threadId, { ...team, requirement: 'missing' })).status).toBe(404)
  expect((await request(a.threadId, { ...team, space: 'missing' })).status).toBe(404)
  for (const input of [undefined, link]) {
    expect((await call('/s/shop/space' + path(a.threadId), input, 'bob')).status).toBe(403)
  }
  for (const input of [
    {}, { message: a.id }, { ...link, to: a.threadId }, { ...link, to: '../x' }, { ...link, from: b.threadId },
    { ...link, text: '不应入库' }, { ...team, ...link }, { message: a.id, space: team.space }, { ...team, requirement: '..' },
  ]) expect((await request(a.threadId, input)).status, JSON.stringify(input)).toBe(400)
  for (const role of ['user', 'system'] as const) {
    await alice.saveMessage({ ...a, id: role, role })
    expect((await request(a.threadId, { ...link, message: role })).status).toBe(404)
  }
  expect(await alice.read('handoffs.json')).toBeUndefined()
})

it('失败和已停止的回复只能继续私人会话，生成中的消息不能交接', async () => {
  const { a, alice, request, link, team } = await fixture()
  for (const status of ['stopped', 'error', 'streaming'] as const) {
    await alice.saveMessage({ ...a, id: status, status, text: '' })
    expect((await request(a.threadId, { ...team, message: status })).status).toBe(409)
    expect((await request(a.threadId, { ...link, message: status })).status).toBe(status === 'streaming' ? 409 : 200)
  }
  expect((await request(a.threadId)).data.items).toHaveLength(2)
})

it('空间权限变化即时生效，失去访问权限时重试也不能返回记录，私人关联不受影响', async () => {
  const { a, request, link, team, access } = await fixture()
  const first = await request(a.threadId, link)
  const second = await request(a.threadId, team)
  await access(false)
  expect((await request(a.threadId)).data).toEqual({ items: [first.data.item] })
  expect((await request(a.threadId, team)).status).toBe(403)
  await access(true)
  expect((await request(a.threadId)).data).toEqual({ items: [second.data.item, first.data.item] })
})

it('团队删除需求后不再返回记录，同一需求编号被重新使用也不会接上旧会话', async () => {
  const { a, request, call, team } = await fixture()
  const original = await request(a.threadId, team)
  expect(original.status).toBe(200)
  const base = '/s/shop/requirements'
  expect((await call(`${base}/${team.requirement}`, { reason: '清理旧需求' }, 'bob', 'DELETE')).status).toBe(204)
  expect((await request(a.threadId)).data).toEqual({ items: [] })
  expect((await request(a.threadId, team)).status).toBe(404)
  expect((await call(base, { id: team.requirement, title: '另一个需求', start: false }, 'bob')).status).toBe(200)
  expect((await request(a.threadId)).data).toEqual({ items: [] })
  const fresh = await request(a.threadId, team)
  expect(fresh.status).toBe(200)
  expect(fresh.data.item.createdAt).not.toBe(original.data.item.createdAt)
  expect((await request(a.threadId)).data).toEqual({ items: [fresh.data.item] })
})

it('删除会话与新增交接共用私有存储锁，清理所有入边和出边，保留无关记录', async () => {
  const { a, b, c, alice, request, remove, link, team } = await fixture()
  const other = await request(a.threadId, team)
  await request(a.threadId, link)
  await request(b.threadId, { message: b.id, to: c.threadId })
  await alice.setStatus(b.threadId, 'replying')
  expect((await remove(b.threadId)).status).toBe(409)
  expect((await request(b.threadId)).data.items).toHaveLength(2)
  await alice.setStatus(b.threadId)
  const [added, deleted] = await Promise.all([request(b.threadId, { ...team, message: b.id }), remove(b.threadId)])
  expect([200, 404]).toContain(added.status)
  expect(deleted.status).toBe(204)
  expect((await request(a.threadId)).data).toEqual({ items: [other.data.item] })
  expect((await request(c.threadId)).data).toEqual({ items: [] })
  expect(await alice.read('handoffs.json')).toEqual([other.data.item])
  expect((await request(a.threadId, link)).status).toBe(404)
  expect((await remove(a.threadId)).status).toBe(204)
  expect(await alice.read('handoffs.json')).toEqual([])
})
