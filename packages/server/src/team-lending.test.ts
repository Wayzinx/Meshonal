import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject, openProject, type HarnessEvent, type HarnessRequest, type ProjectStores, type UserDevice, type UserDevicePairing } from '@meshonal/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRemoteHarnessResolver, createServer, enqueueTeamJob, teamJobs, teamNodes, type RunningServer } from './index.js'
import { cancelTeamJob, deviceLoad, matchTeamNodes } from './team-hub.js'

const headers = { 'content-type': 'application/json' }
let root: string
let server: RunningServer

const memberList = (role = 'member') => [{ id: 'owner', name: 'Owner', role: 'owner' }, { id: 'ann', name: 'Ann', role }]
async function setMembers(role?: string) {
  const dir = join(root, 'alpha')
  const { config } = await openProject(dir)
  await writeFile(join(dir, 'meshonal.config.json'), JSON.stringify({ ...config, space: { id: 'alpha' }, members: memberList(role) }))
}

beforeEach(async () => {
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined)
  root = await mkdtemp(join(tmpdir(), 'meshonal-lending-'))
  await initProject(join(root, 'alpha'))
  await setMembers()
  server = await createServer({ spacesDir: root, port: 0 })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await server.close()
  await rm(root, { recursive: true, force: true })
})

const alpha = (): Promise<ProjectStores> => openProject(join(root, 'alpha'))
const api = async (path: string, method = 'GET', user = 'ann', input?: object) => {
  const response = await fetch(server.url + path, { method, headers: { ...headers, 'x-meshonal-user': user }, body: input ? JSON.stringify(input) : undefined })
  const text = await response.text()
  return { status: response.status, data: text ? JSON.parse(text) : undefined }
}

const agents = [
  { harness: 'claude-code', displayName: 'Claude Code', available: true },
  { harness: 'codex', displayName: 'Codex', available: true },
  { harness: 'trae', displayName: 'TRAE CLI', available: false, reason: '未登录' },
]
const dirs = [{ id: 'dapp', label: '~/code/app', git: true }, { id: 'dnotes', label: '~/notes' }]
interface Job { id: string; claimId: string; prompt: string; workspace?: string; dir?: string; sessionKey?: string }

/** ann 登记一台自己的电脑并让 Link 连上。 */
async function connect(displayName = 'Ann 的 Mac', user = 'ann') {
  const { data: pairing } = await api('/api/me/devices', 'POST', user, { displayName, platform: 'mac' }) as { data: UserDevicePairing }
  const node = pairing.device.id
  const call = async (action: string, input: object, token?: string) => {
    const response = await fetch(`${server.url}/api/team-worker/v1/${pairing.scope}/${node}/${action}`, {
      method: 'POST', headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ harness: 'auto', session: 'link-1', ...input }),
    })
    return { status: response.status, data: await response.json() as Record<string, unknown> }
  }
  const { token } = (await call('link', { code: pairing.code })).data as { token: string }
  let seq = 1
  const pollAll = async () => (await call('poll', { poll: seq++, agents, dirs, platform: 'mac', maxConcurrency: 2 }, token)).data
  const poll = async () => (await pollAll()).job as Job | null
  const setup = async () => (await pollAll()).setup
  const finish = (job: Job, outcome: object) => call('finish', { id: job.id, claimId: job.claimId, ...outcome }, token)
  const heartbeat = (job: Job) => call('heartbeat', { id: job.id, claimId: job.claimId }, token)
  const events = (job: Job, list: HarnessEvent[]) => call('events', { id: job.id, claimId: job.claimId, events: list }, token)
  expect(await poll()).toBeNull()
  return { node, scope: pairing.scope, poll, setup, finish, heartbeat, events }
}

const lend = (node: string, input: object = {}, user = 'ann') =>
  api(`/api/me/devices/${node}/grants/alpha`, 'PUT', user, { scope: 'pipeline', dir: 'dapp', agents: ['codex'], ...input })
const task = (nodeId: string, extra: object = {}) => ({ id: `t-${Math.random().toString(36).slice(2, 10)}`, nodeId, harness: 'codex', prompt: '看下构建为什么慢', actorId: 'owner', ...extra })
async function until<T>(read: () => Promise<T | null | undefined>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await read()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('等不到')
}

it('只有机主能借，目录要是 Git 仓库；借出前空间看不到，借出后只看得到勾了的 Agent 和那个目录', async () => {
  const mac = await connect()
  const stores = await alpha()
  expect(await teamNodes(stores)).toEqual([])
  await expect(enqueueTeamJob(stores, task(mac.node))).rejects.toMatchObject({ status: 409 })

  expect((await lend(mac.node, {}, 'owner')).status).toBe(404)
  expect(await lend(mac.node, { dir: 'dnotes' })).toMatchObject({ status: 409, data: { error: expect.stringContaining('不是 Git 仓库') } })
  expect(await lend(mac.node, { agents: ['pi'] })).toMatchObject({ status: 409 })
  expect(await lend(mac.node, { scope: 'all' })).toMatchObject({ status: 400 })

  const { data } = await lend(mac.node, { scope: 'tasks' }) as { data: UserDevice }
  expect(data.grants).toEqual([{ spaceId: 'alpha', scope: 'tasks', dir: 'dapp', agents: ['codex'], grantedAt: expect.any(String) }])
  expect(await teamNodes(stores)).toEqual([expect.objectContaining({ id: mac.node, displayName: 'Ann 的 Mac', harness: 'codex', lent: 'tasks', online: true, workspaceModes: ['worktree'] })])
  const page = (await api('/api/s/alpha/space/devices', 'GET', 'owner')).data as { devices: unknown[] }
  expect(page.devices).toEqual([expect.objectContaining({ nodeId: mac.node, lent: { by: 'ann', scope: 'tasks', dir: '~/code/app', activeCount: 0 }, agents: [expect.objectContaining({ harness: 'codex' })] })])
  expect(JSON.stringify(page.devices)).not.toContain('~/notes')
})

it('派给借来的设备：进机主那一个队列，一律在借出目录的独立 worktree 里做，结果回到空间；机主自己的对话先走', async () => {
  const mac = await connect()
  await lend(mac.node, { scope: 'tasks' })
  const stores = await alpha()
  const lent = task(mac.node, { workspace: 'shared' })
  await enqueueTeamJob(stores, lent)
  await expect(enqueueTeamJob(stores, task(mac.node, { harness: 'claude-code' }))).rejects.toThrow('没有借出 claude-code')
  await expect(enqueueTeamJob(stores, task(mac.node, { pipeline: true }))).rejects.toThrow('没有放开流水线')
  expect(await teamJobs(stores)).toEqual([expect.objectContaining({ id: lent.id, status: 'queued' })])

  const created = await api('/api/steward/threads', 'POST', 'ann', { text: '我自己的事', runtime: { device: mac.node, harness: 'claude-code', dir: 'dnotes' } })
  expect(created.status).toBe(200)
  const hub = { meshonalDir: join(root, '.meshonal-team-link', 'accounts', mac.scope, '.meshonal'), config: {} }
  await until(async () => (await deviceLoad(hub)).get(mac.node)?.activeCount === 2)
  expect((await api('/api/me/devices')).data[0]).toMatchObject({ activeCount: 2, lentActive: { alpha: 1 } })
  // 空间的活先排进来，领到的仍是机主自己的
  const mine = (await mac.poll())!
  expect(mine).toMatchObject({ prompt: '我自己的事', dir: 'dnotes' })
  const job = (await mac.poll())!
  expect(job).toMatchObject({ id: lent.id, dir: 'dapp', workspace: 'worktree' })
  expect((await mac.finish(job, { status: 'succeeded', result: '缓存没命中' })).status).toBe(200)
  expect(await teamJobs(stores)).toEqual([expect.objectContaining({ id: lent.id, status: 'succeeded', result: '缓存没命中' })])
  // 机主的会话作业不出现在空间里；设备移除以后，空间派过的作业还查得到
  expect(JSON.stringify(await teamJobs(stores))).not.toContain(mine.id)
  await mac.finish(mine, { status: 'succeeded', result: '好了', finalText: '好了' })
  expect((await api(`/api/me/devices/${mac.node}`, 'DELETE')).status).toBe(204)
  expect(await teamNodes(stores)).toEqual([])
  expect(await teamJobs(stores)).toEqual([expect.objectContaining({ id: lent.id, status: 'succeeded' })])
})

it('流水线用借来的设备：写明为什么选它，事件和结果回到节点', async () => {
  const mac = await connect()
  await lend(mac.node)
  const stores = await alpha()
  const remote = createRemoteHarnessResolver(stores)({ harness: 'codex', target: { locality: 'remote' } })!
  const seen: HarnessEvent[] = []
  const running = remote.run({ prompt: '写方案', cwd: root } as HarnessRequest, event => seen.push(event))
  const job = await until(mac.poll)
  await mac.events(job, [{ type: 'started', sessionId: 's-1' }])
  await mac.finish(job, { status: 'succeeded', result: 'ok', finalText: '方案好了' })
  expect(await running).toMatchObject({ ok: true, finalText: '方案好了' })
  expect(seen).toContainEqual({ type: 'started', sessionId: 's-1', deviceId: mac.node })
  expect(seen).toContainEqual(expect.objectContaining({ type: 'message', text: expect.stringMatching(/已派发至远端设备「Ann 的 Mac」.*只有它能接：在跑 0\/2，ann 借出/) }))
})

it('收回后随即结束空间派来的作业；机主不再是成员时也不再接活', async () => {
  const mac = await connect()
  await lend(mac.node)
  const stores = await alpha()
  const [running, queued] = [task(mac.node), task(mac.node)]
  await enqueueTeamJob(stores, running)
  const job = await until(mac.poll)
  await enqueueTeamJob(stores, queued)
  expect((await api(`/api/me/devices/${mac.node}/grants/alpha`, 'DELETE')).data).not.toHaveProperty('grants')
  expect(await teamJobs(stores)).toEqual([running, queued].map(({ id }) => expect.objectContaining({ id, status: 'failed', result: expect.stringContaining('收回') })))
  expect((await mac.heartbeat(job)).status).toBe(409)
  expect(await teamNodes(stores)).toEqual([])
  await expect(enqueueTeamJob(stores, task(mac.node))).rejects.toMatchObject({ status: 403 })

  await lend(mac.node)
  const again = task(mac.node)
  await enqueueTeamJob(stores, again)
  const held = await until(mac.poll)
  await setMembers('viewer')
  expect((await mac.heartbeat(held)).status).toBe(409)
  expect(await teamNodes(await alpha())).toEqual([])
})

it('登录跟着机器走：机主在「我的设备」里登录一次；空间不能替机主装 Agent 或登录', async () => {
  const mac = await connect()
  await lend(mac.node)
  const path = `/api/me/devices/${mac.node}/agents`
  const { data: started } = await api(`${path}/codex/login`, 'POST', 'ann', {})
  expect(started).toMatchObject({ nodeId: mac.node, kind: 'login', agent: 'codex', status: 'queued' })
  expect((await api('/api/me/devices')).data[0].setupTasks).toEqual([expect.objectContaining({ id: started.id })])
  expect((await api(`/api/me/devices/${mac.node}/setup-tasks/${started.id}`)).data).toMatchObject({ id: started.id })
  expect(await mac.setup()).toMatchObject({ id: started.id, kind: 'login', agent: 'codex' })
  expect((await api(`${path}/nope/install`, 'POST', 'ann', {})).status).toBe(404)
  for (const user of ['owner', 'nobody']) expect((await api(`${path}/codex/login`, 'POST', user, {})).status).toBe(404)
  expect((await api(`/api/s/alpha/space/devices/${mac.node}/agents/codex/login`, 'POST', 'owner', { reason: '试一下' })).status).toBe(404)
})

it('空间 Owner 能把借来的设备移出空间，普通成员不行；空间能取消自己派的作业', async () => {
  const mac = await connect()
  await lend(mac.node)
  const stores = await alpha()
  const job = task(mac.node)
  await enqueueTeamJob(stores, job)
  await cancelTeamJob(stores, job.id, '不用了')
  expect(await teamJobs(stores)).toEqual([expect.objectContaining({ id: job.id, status: 'failed', result: '不用了' })])
  await expect(cancelTeamJob(stores, 'nope', 'x')).rejects.toMatchObject({ status: 404 })
  expect((await api(`/api/s/alpha/space/devices/lent/${mac.node}`, 'DELETE', 'ann')).status).toBe(403)
  expect((await api(`/api/s/alpha/space/devices/lent/${mac.node}`, 'DELETE', 'owner')).status).toBe(200)
  expect((await api('/api/me/devices')).data[0]).not.toHaveProperty('grants')
})

it('选不出设备时逐台说明差在哪；登录过期只冷却那一台，自动换下一台', async () => {
  const stores = await alpha()
  const remote = createRemoteHarnessResolver(stores)
  expect(await remote({ harness: 'codex' })!.available()).toEqual({ ok: false, reason: expect.stringContaining('还没有连上过设备') })
  const [first, second] = [await connect('甲'), await connect('乙', 'owner')]
  await lend(first.node)
  await lend(second.node, {}, 'owner')
  const reasons = async (criteria: object) => Object.fromEntries((await matchTeamNodes(stores, { harness: 'codex', ...criteria })).rejected.map(item => [item.name, item.reason]))
  expect(await reasons({ platform: 'linux' })).toEqual({ 甲: '不是 Linux', 乙: '不是 Linux' })
  expect(await reasons({ tags: ['gpu'] })).toEqual({ 甲: '没有标签 gpu', 乙: '没有标签 gpu' })
  expect(await reasons({ harness: 'trae' })).toEqual({ 甲: '机主没有借出 trae', 乙: '机主没有借出 trae' })
  // 在跑的少的排前面
  const [busy] = (await matchTeamNodes(stores, { harness: 'codex' })).matches
  const warmup = task(busy!.id)
  await enqueueTeamJob(stores, warmup)
  expect((await matchTeamNodes(stores, { harness: 'codex' })).matches.map(item => [item.id === busy!.id, item.why])).toEqual([[false, expect.stringContaining('在跑 0/2')], [true, expect.stringContaining('在跑 1/2')]])
  await cancelTeamJob(stores, warmup.id, '只是占个位')

  const devices = { [first.node]: first, [second.node]: second }
  const seen: string[] = []
  const running = remote({ harness: 'codex', target: { locality: 'remote' } })!.run({ prompt: '写方案', cwd: root } as HarnessRequest, event => { if (event.type === 'message') seen.push(event.text) })
  const claimed = async () => { for (const [id, device] of Object.entries(devices)) { const job = await device.poll(); if (job) return { id, device, job } } }
  const one = await until(claimed)
  await one.device.finish(one.job, { status: 'failed', result: 'Not logged in · Please run /login' })
  const two = await until(claimed)
  expect(two.id).not.toBe(one.id)
  await two.device.finish(two.job, { status: 'succeeded', result: 'ok', finalText: '好了' })
  expect(await running).toMatchObject({ ok: true, finalText: '好了' })
  expect(seen.some(text => text.includes('登录或认证失败') && text.includes('换一台再试'))).toBe(true)
  expect(await reasons({})).toEqual({ [one.id === first.node ? '甲' : '乙']: expect.stringContaining('冷却中（登录或认证失败') })
})
