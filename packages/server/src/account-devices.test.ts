import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject, type StewardMessage, type StewardThread, type UserDevice, type UserDeviceHostInfo, type UserDevicePairing } from '@meshonal/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { accountScope } from './account-devices.js'
import { devicePrompt } from './device-sessions.js'
import { createServer, type LocalWorkerLaunchOptions, type RunningServer } from './index.js'

const json = { 'content-type': 'application/json' }
let root: string
let server: RunningServer

beforeEach(async () => {
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined)
  root = await mkdtemp(join(tmpdir(), 'meshonal-account-devices-'))
  const dir = join(root, 'alpha')
  const stores = await initProject(dir)
  const members = [{ id: 'owner', name: 'Owner', role: 'owner' }, { id: 'reader', name: 'Reader', role: 'member' }]
  await writeFile(join(dir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members }))
  server = await createServer({ spacesDir: root, port: 0 })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await server.close()
  await rm(root, { recursive: true, force: true })
})

function api(path: string, method = 'GET', user = 'owner', input?: object) {
  return fetch(server.url + path, { method, headers: { ...json, 'x-meshonal-user': user }, body: input ? JSON.stringify(input) : undefined })
}

function worker(scope: string, node: string, action: string, input: object, token?: string) {
  return fetch(`${server.url}/api/team-worker/v1/${scope}/${node}/${action}`, {
    method: 'POST',
    headers: { ...json, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ harness: 'auto', session: 'link-1', ...input }),
  })
}

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error(`等不到：${what}`)
}

const agents = [
  { harness: 'claude-code', displayName: 'Claude Code', available: true, state: 'ready' },
  { harness: 'codex', displayName: 'Codex', available: false, reason: '未登录' },
  { harness: 'trae', displayName: 'TRAE CLI', available: true, state: 'ready', transport: 'cli', models: ['trae-fixture'] },
]
const dirs = [{ id: 'dcode', label: '~/code/app', git: true }, { id: 'dnotes', label: '~/notes' }]

/** 登记一台设备并让 Link 连上、报一次能力；返回之后轮询用的序号。 */
async function pairDevice() {
  const created = await api('/api/me/devices', 'POST', 'owner', { displayName: 'MacBook', platform: 'mac' })
  expect(created.status).toBe(200)
  const pairing = await created.json() as UserDevicePairing
  expect(pairing.scope).toBe(accountScope('owner'))
  expect(pairing.device).toMatchObject({ displayName: 'MacBook', status: 'pending' })
  const linked = await worker(pairing.scope, pairing.device.id, 'link', { code: pairing.code })
  expect(linked.status).toBe(200)
  const { token } = await linked.json() as { token: string }
  const link = { scope: pairing.scope, node: pairing.device.id, token, poll: 1 }
  const first = await poll(link)
  expect(first.job).toBeNull()
  return link
}

type Link = { scope: string; node: string; token: string; poll: number }
async function poll(link: Link, reportedDirs = dirs): Promise<{ job: { id: string; claimId: string; prompt: string; harness?: string; model?: string; effort?: string; sessionId?: string; dir?: string; sessionKey?: string; workspace?: string } | null }> {
  const response = await worker(link.scope, link.node, 'poll', { poll: link.poll++, agents, dirs: reportedDirs, platform: 'mac', maxConcurrency: 2, workspaceModes: ['shared', 'worktree'] }, link.token)
  expect(response.status).toBe(200)
  return response.json() as never
}

async function claim(link: Link) {
  return until(async () => (await poll(link)).job ?? undefined, '设备领到作业')
}

async function reply(threadId: string, user = 'owner') {
  return until(async () => {
    const body = await (await api(`/api/steward/threads/${threadId}`, 'GET', user)).json() as { thread: StewardThread; messages: StewardMessage[] }
    const last = body.messages.at(-1)
    return last?.role === 'steward' && last.status !== 'streaming' && body.thread.status !== 'replying' ? { ...body, last } : undefined
  }, '设备回复写完')
}

it('账号设备：本人登记一次就能用，Link 用账号作用域连上；别人看不到', async () => {
  // 还没登记过设备时查列表，不能顺带建出权限不对的 Team Link 根目录（那样之后谁都配对不了）
  expect(await (await api('/api/me/devices')).json()).toEqual([])
  expect(await (await api('/api/me/devices')).json()).toEqual([])
  const link = await pairDevice()
  const mine = await (await api('/api/me/devices')).json() as UserDevice[]
  expect(mine).toEqual([expect.objectContaining({ id: link.node, displayName: 'MacBook', platform: 'mac', status: 'online', dirs, agents: expect.any(Array) })])
  expect(await (await api('/api/me/devices', 'GET', 'reader')).json()).toEqual([])
  // 空间的设备页不列账号设备
  const space = await (await api('/api/s/alpha/space/devices')).json() as { devices: unknown[] }
  expect(space.devices).toEqual([])
  // 重新领码：旧凭据失效，回到待配对
  const again = await (await api(`/api/me/devices/${link.node}/pair`, 'POST')).json() as UserDevicePairing
  expect(again.device.status).toBe('pending')
  expect((await worker(link.scope, link.node, 'poll', { poll: link.poll++ }, link.token)).status).toBe(401)
  // 别人不能替我重新配对或移除
  expect((await api(`/api/me/devices/${link.node}/pair`, 'POST', 'reader')).status).toBe(404)
  expect((await api(`/api/me/devices/${link.node}`, 'DELETE', 'reader')).status).toBe(404)
  expect((await api(`/api/me/devices/${link.node}`, 'DELETE')).status).toBe(204)
  expect(await (await api('/api/me/devices')).json()).toEqual([])
})

it('设备会话：每轮是一次设备作业，事件进会话；能续原会话就只发新话，停止即取消作业', async () => {
  const link = await pairDevice()
  const runtime = { device: link.node, harness: 'claude-code', dir: 'dnotes' }
  const created = await api('/api/steward/threads', 'POST', 'owner', { text: '帮我整理一下笔记目录', runtime })
  expect(created.status).toBe(200)
  const { thread } = await created.json() as { thread: StewardThread }
  expect(thread.runtime).toEqual(runtime)

  const job = await claim(link)
  expect(job).toMatchObject({ harness: 'claude-code', prompt: '帮我整理一下笔记目录', dir: 'dnotes', sessionKey: thread.id, workspace: 'shared' })
  expect(job.sessionId).toBeUndefined()
  expect(job).not.toHaveProperty('model')
  expect(job).not.toHaveProperty('effort')
  const events = [
    { type: 'started', sessionId: 'claude-1', model: 'claude-sonnet' },
    { type: 'message', role: 'assistant', text: '我先看看有哪些文件。' },
    { type: 'tool_call', tool: 'Bash', input: '{"command":"ls"}', phase: 'start', callId: 't1' },
    { type: 'tool_call', tool: 'tool_result', input: '', output: 'a.md b.md', ok: true, phase: 'end', callId: 't1' },
    { type: 'message', role: 'assistant', text: '整理好了：两份笔记。' },
  ]
  expect((await worker(link.scope, link.node, 'events', { id: job.id, claimId: job.claimId, events }, link.token)).status).toBe(200)
  expect((await worker(link.scope, link.node, 'finish', { id: job.id, claimId: job.claimId, status: 'succeeded', result: '整理好了：两份笔记。', finalText: '整理好了：两份笔记。', sessionId: 'claude-1' }, link.token)).status).toBe(200)
  const first = await reply(thread.id)
  expect(first.last).toMatchObject({ status: 'done', text: '整理好了：两份笔记。', thinking: '我先看看有哪些文件。', author: { type: 'agent', role: 'device', harness: 'claude-code', model: 'claude-sonnet' } })
  expect(first.last.tools).toEqual([expect.objectContaining({ tool: 'Bash', input: { command: 'ls' }, ok: true, output: 'a.md b.md' })])
  expect(first.thread.status).toBeUndefined()

  // 第二轮续同一个 Claude 会话：只发新的话
  expect((await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '再按日期排一下' })).status).toBe(200)
  const second = await claim(link)
  expect(second).toMatchObject({ prompt: '再按日期排一下', sessionId: 'claude-1' })
  await worker(link.scope, link.node, 'finish', { id: second.id, claimId: second.claimId, status: 'succeeded', result: '排好了', finalText: '排好了', sessionId: 'claude-1' }, link.token)
  expect((await reply(thread.id)).last.text).toBe('排好了')

  // 第三轮中途停止：作业被取消，设备下次上报时得知
  await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '顺便删掉空文件' })
  const third = await claim(link)
  expect((await (await api(`/api/steward/threads/${thread.id}/stop`, 'POST')).json())).toEqual({ stopped: true })
  const stopped = await reply(thread.id)
  expect(stopped.last.status).toBe('stopped')
  const cancelled = await (await worker(link.scope, link.node, 'events', { id: third.id, claimId: third.claimId, events: [] }, link.token)).json()
  expect(cancelled).toEqual({ ok: true, cancelled: true })

  // 设备会话不能中途换设备或 Agent
  expect((await api(`/api/steward/threads/${thread.id}`, 'PATCH', 'owner', { runtime: { harness: 'native' } })).status).toBe(409)
})

it('设备直聊只接受设备上报的模型，并在每轮把模型和思考强度交给 Link', async () => {
  const link = await pairDevice()
  const base = { device: link.node, harness: 'trae', dir: 'dnotes' }
  const open = (overrides: object) => api('/api/steward/threads', 'POST', 'owner', { text: '看看笔记', runtime: { ...base, ...overrides } })
  expect((await open({ model: 'not-on-device', effort: 'high' })).status).toBe(409)
  expect((await open({ model: 'trae-fixture', effort: 'unknown' })).status).toBe(400)
  expect((await open({ effort: 'high' })).status).toBe(400)
  expect((await open({ model: 'trae-fixture', provider: 'external' })).status).toBe(400)

  const choices = { model: 'trae-fixture', effort: 'high' }
  const created = await open(choices)
  expect(created.status).toBe(200)
  const { thread } = await created.json() as { thread: StewardThread }
  expect(thread.runtime).toEqual({ ...base, ...choices })
  const finish = async () => {
    const job = await claim(link)
    expect(job).toMatchObject({ harness: 'trae', ...choices, sessionKey: thread.id })
    expect((await worker(link.scope, link.node, 'finish', { id: job.id, claimId: job.claimId, status: 'succeeded', result: '已看完' }, link.token)).status).toBe(200)
    await reply(thread.id)
  }
  await finish()
  expect((await api(`/api/steward/threads/${thread.id}`, 'PATCH', 'owner', { runtime: { ...base, model: choices.model, effort: 'low' } })).status).toBe(409)
  expect((await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '还有呢' })).status).toBe(200)
  await finish()
})

it('保存过的工作目录撤销后不会退回到默认目录；未指定目录的旧 Link 仍可用', async () => {
  const link = await pairDevice()
  const base = { device: link.node, harness: 'claude-code' }
  const open = (overrides: object) => api('/api/steward/threads', 'POST', 'owner', { text: '看看笔记', runtime: { ...base, ...overrides } })
  expect((await open({ dir: 'dnotes', workspace: 'worktree' })).status).toBe(409)
  const created = await open({ dir: 'dnotes' })
  expect(created.status).toBe(200)
  const { thread } = await created.json() as { thread: StewardThread }
  const job = await claim(link)
  expect(job.dir).toBe('dnotes')
  await worker(link.scope, link.node, 'finish', { id: job.id, claimId: job.claimId, status: 'succeeded', result: '完成' }, link.token)
  await reply(thread.id)

  expect((await poll(link, [])).job).toBeNull()
  expect((await open({ dir: 'dnotes' })).status).toBe(409)
  await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '继续' })
  expect((await reply(thread.id)).last).toMatchObject({ status: 'error', error: expect.stringContaining('未上报此工作目录') })
  expect((await poll(link, [])).job).toBeNull()
  const legacy = await open({})
  expect(legacy.status).toBe(200)
  const old = await until(async () => (await poll(link, [])).job ?? undefined, '旧 Link 领到默认目录作业')
  expect(old.dir).toBeUndefined()
  await worker(link.scope, link.node, 'finish', { id: old.id, claimId: old.claimId, status: 'succeeded', result: '完成' }, link.token)
})

it('设备失败、离线和越权都写成可读的原因', async () => {
  const link = await pairDevice()
  // 别人拿我的设备 id 开会话：找不到
  expect((await api('/api/steward/threads', 'POST', 'reader', { text: 'hi', runtime: { device: link.node, harness: 'claude-code' } })).status).toBe(404)
  // 总管不能用个人设备
  expect((await api('/api/s/alpha/space/steward/threads', 'POST', 'owner', { text: 'hi', runtime: { device: link.node, harness: 'claude-code' } })).status).toBe(400)
  // 设备上没有的目录
  expect((await api('/api/steward/threads', 'POST', 'owner', { text: 'hi', runtime: { device: link.node, harness: 'claude-code', dir: 'nope' } })).status).toBe(409)

  const { thread } = await (await api('/api/steward/threads', 'POST', 'owner', { text: '跑一下测试', runtime: { device: link.node, harness: 'claude-code', dir: 'dcode', workspace: 'worktree' } })).json() as { thread: StewardThread }
  const job = await claim(link)
  expect(job).toMatchObject({ workspace: 'worktree', dir: 'dcode' })
  await worker(link.scope, link.node, 'finish', { id: job.id, claimId: job.claimId, status: 'failed', result: 'Claude Code 运行失败（1）' }, link.token)
  const failed = await reply(thread.id)
  expect(failed.last).toMatchObject({ status: 'error', error: 'Claude Code 运行失败（1）' })
  expect(failed.thread.status).toBe('error')

  // 没续上原会话时带上前文
  await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '再试一次' })
  const retry = await claim(link)
  expect(retry.sessionId).toBeUndefined()
  expect(retry.prompt).toContain('我：跑一下测试')
  expect(retry.prompt.endsWith('再试一次')).toBe(true)
  await worker(link.scope, link.node, 'finish', { id: retry.id, claimId: retry.claimId, status: 'succeeded', result: '通过了', finalText: '通过了', changedFiles: ['src/a.ts'] }, link.token)
  expect((await reply(thread.id)).last.text).toBe('通过了\n\n改动了 1 个文件（在这个会话的独立 worktree 里，没有合并）：`src/a.ts`')

  // 设备移除后再发：说清楚
  expect((await api(`/api/me/devices/${link.node}`, 'DELETE')).status).toBe(204)
  await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '还在吗' })
  expect((await reply(thread.id)).last).toMatchObject({ status: 'error', error: expect.stringContaining('设备不存在') })
})

it('只读只给 Claude Code、Codex，不能和 worktree 一起；只有 Claude Code 续原会话，别的 Agent 每轮带前文', async () => {
  const link = await pairDevice()
  const more = [agents[0], { harness: 'codex', displayName: 'Codex', available: true, state: 'ready' }, { harness: 'gemini-cli', displayName: 'Gemini CLI', available: true, state: 'ready' }]
  type Job = { id: string; claimId: string; prompt: string; harness?: string; sessionId?: string; readOnly?: boolean; workspace?: string }
  const report = async () => {
    const response = await worker(link.scope, link.node, 'poll', { poll: link.poll++, agents: more, dirs, platform: 'mac', maxConcurrency: 2, workspaceModes: ['shared', 'worktree'] }, link.token)
    return (await response.json() as { job: Job | null }).job ?? undefined
  }
  expect(await report()).toBeUndefined()
  const open = (runtime: object, text = 'hi') => api('/api/steward/threads', 'POST', 'owner', { text, runtime: { device: link.node, ...runtime } })
  expect((await open({ harness: 'claude-code', dir: 'dcode', workspace: 'worktree', readOnly: true })).status).toBe(400)
  expect((await open({ harness: 'gemini-cli', dir: 'dnotes', readOnly: true })).status).toBe(409)

  const { thread } = await (await open({ harness: 'codex', dir: 'dnotes', readOnly: true }, '看看笔记')).json() as { thread: StewardThread }
  const job = await until(report, '设备领到只读作业')
  expect(job).toMatchObject({ harness: 'codex', readOnly: true, workspace: 'shared' })
  // Codex 报了会话 id 也不拿来续：设备上的 Codex 是临时会话，下一轮带前文
  await worker(link.scope, link.node, 'finish', { id: job.id, claimId: job.claimId, status: 'succeeded', result: '两份', finalText: '两份', sessionId: 'codex-1' }, link.token)
  await reply(thread.id)
  await api(`/api/steward/threads/${thread.id}/messages`, 'POST', 'owner', { text: '再看一次' })
  const next = await until(report, '第二轮')
  expect(next).toMatchObject({ readOnly: true })
  expect(next.sessionId).toBeUndefined()
  expect(next.prompt).toContain('我：看看笔记')
  expect(next.prompt.endsWith('再看一次')).toBe(true)
  await worker(link.scope, link.node, 'finish', { id: next.id, claimId: next.claimId, status: 'succeeded', result: '还是两份', finalText: '还是两份' }, link.token)
  await reply(thread.id)
})

it('续不上原会话时把前文和附件一起带上，能续时只发新话', () => {
  const history = [
    { id: '1', threadId: 't', role: 'user', at: '', text: '第一句' },
    { id: '2', threadId: 't', role: 'steward', at: '', text: '第一句的回答' },
  ] as StewardMessage[]
  const turn = { text: '第二句', history, attachments: [{ name: 'a.txt', content: 'hello' }] }
  expect(devicePrompt(turn, true)).toBe('第二句\n\n附件 a.txt：\n```\nhello\n```')
  const fresh = devicePrompt(turn, false)
  expect(fresh).toContain('我：第一句\n\n你：第一句的回答')
  expect(fresh.endsWith('第二句\n\n附件 a.txt：\n```\nhello\n```')).toBe(true)
  expect(Buffer.byteLength(devicePrompt({ text: 'x'.repeat(200_000), history: [] }, true))).toBeLessThanOrEqual(60 * 1024 + 3)
})

function fakeSshProcess() {
  const proc = new EventEmitter() as ChildProcess & { stdinData: string; killedSignals: string[] }
  const stdin = new PassThrough()
  const stderr = new PassThrough()
  proc.stdinData = ''
  proc.killedSignals = []
  stdin.on('data', (chunk: Buffer) => { proc.stdinData += chunk.toString('utf8') })
  Object.assign(proc, {
    stdin, stderr, exitCode: null, signalCode: null,
    kill(sig: NodeJS.Signals = 'SIGTERM') {
      proc.killedSignals.push(sig)
      ;(proc as { signalCode: NodeJS.Signals | null }).signalCode = sig
      proc.emit('close', null, sig)
      return true
    },
  })
  return proc
}

it('账号设备支持本机免配对直连、SSH 一键托管重连与 Hub 重启自动恢复', async () => {
  await server.close()
  const extraDir = join(root, 'extra-work')
  await mkdir(extraDir, { recursive: true })
  const localLaunches: LocalWorkerLaunchOptions[] = []
  const spawnedSsh: Array<{ args: string[]; proc: ReturnType<typeof fakeSshProcess> }> = []
  const runLocalWorker = async (opts: LocalWorkerLaunchOptions, signal: AbortSignal) => {
    localLaunches.push(opts)
    // 模拟本机 Worker 立即向 Hub 上报在线
    await fetch(`${opts.hub}/api/team-worker/v1/${opts.space}/${opts.node}/poll`, {
      method: 'POST',
      headers: { ...json, authorization: `Bearer ${opts.token}` },
      body: JSON.stringify({ harness: 'auto', session: `local-${localLaunches.length}`, poll: 1, agents, dirs }),
      signal,
    }).catch(() => {})
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }
  const sshSpawn = ((_cmd: string, args: string[]) => {
    const proc = fakeSshProcess()
    spawnedSsh.push({ args, proc })
    return proc
  }) as unknown as typeof spawn
  server = await createServer({ spacesDir: root, port: 0, runLocalWorker, sshSpawn })

  const host = await (await api('/api/me/devices/host')).json() as UserDeviceHostInfo
  expect(host).toMatchObject({ canUseHost: true, localSupported: true, sshSupported: true, defaultProjectDir: join(root, 'alpha') })

  // 1) 一键接入本机，无需配对码
  const createdLocal = await api('/api/me/devices/local', 'POST', 'owner', { displayName: '我的 Mac' })
  expect(createdLocal.status).toBe(200)
  const localDev = await createdLocal.json() as UserDevice
  expect(localDev).toMatchObject({ displayName: '我的 Mac', source: 'local', local: { projectDir: join(root, 'alpha') } })
  // 不能重复接入第二台本机，且不支持领配对码
  expect((await api('/api/me/devices/local', 'POST', 'owner', {})).status).toBe(409)
  expect((await api(`/api/me/devices/${localDev.id}/pair`, 'POST', 'owner')).status).toBe(400)
  await until(async () => {
    const list = await (await api('/api/me/devices')).json() as UserDevice[]
    return list.find(d => d.id === localDev.id && d.status === 'online')
  }, '本机设备上线')

  // 更新本机工作目录后自动热重启 Worker
  const updated = await api(`/api/me/devices/${localDev.id}`, 'PATCH', 'owner', {
    local: { projectDir: join(root, 'alpha'), dirs: [extraDir] },
  })
  expect(updated.status).toBe(200)
  expect(localLaunches.at(-1)?.dirs).toEqual([extraDir])

  // 2) SSH 一键托管接入 Devbox + 重连轮换 token
  const createdSsh = await api('/api/me/devices/ssh', 'POST', 'owner', {
    displayName: '公司 Devbox',
    platform: 'linux',
    ssh: { target: 'dev@10.0.0.10', projectDir: '~/work/app', concurrency: 2, worktree: true },
  })
  expect(createdSsh.status).toBe(200)
  const sshDev = await createdSsh.json() as UserDevice
  expect(sshDev).toMatchObject({ displayName: '公司 Devbox', source: 'ssh', ssh: { target: 'dev@10.0.0.10', projectDir: '~/work/app' } })
  expect(spawnedSsh).toHaveLength(1)
  const firstSshToken = spawnedSsh[0]!.proc.stdinData.trim()
  const reconn = await api(`/api/me/devices/${sshDev.id}/reconnect`, 'POST', 'owner')
  expect(reconn.status).toBe(200)
  expect(spawnedSsh).toHaveLength(2)
  expect(spawnedSsh[1]!.proc.stdinData.trim()).not.toBe(firstSshToken)

  // 3) 重启 Hub 后，本机与 SSH 设备自动恢复，无需重新配对
  const launchesBefore = localLaunches.length
  const sshBefore = spawnedSsh.length
  await server.close()
  server = await createServer({ spacesDir: root, port: 0, runLocalWorker, sshSpawn })
  await until(async () => (localLaunches.length > launchesBefore && spawnedSsh.length > sshBefore) ? true : undefined, '重启后自动恢复本机与 SSH 设备')
  expect((await api(`/api/me/devices/${sshDev.id}`, 'DELETE', 'owner')).status).toBe(204)
  expect(spawnedSsh.at(-1)!.proc.killedSignals).toContain('SIGTERM')
})

it('autoLocalDevice 仅在全新账号首次启动时自动接入本机，手动移除后不强行复活', async () => {
  await server.close()
  const launches: LocalWorkerLaunchOptions[] = []
  const runLocalWorker = async (opts: LocalWorkerLaunchOptions, signal: AbortSignal) => {
    launches.push(opts)
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }
  server = await createServer({ spacesDir: root, port: 0, runLocalWorker, autoLocalDevice: true })
  const first = await until(async () => {
    const list = await (await api('/api/me/devices')).json() as UserDevice[]
    return list.length === 1 ? list[0] : undefined
  }, '首次启动自动接入本机')
  expect(first.source).toBe('local')
  expect((await api(`/api/me/devices/${first.id}`, 'DELETE', 'owner')).status).toBe(204)

  await server.close()
  const before = launches.length
  server = await createServer({ spacesDir: root, port: 0, runLocalWorker, autoLocalDevice: true })
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(await (await api('/api/me/devices')).json()).toEqual([])
  expect(launches.length).toBe(before)
})
