import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseCliArgs } from './args.js'
import { buildLinkServiceArgs } from './link-service.js'
import * as transport from './team-transport.js'
import { runTeamWorker } from './worker.js'
import { discoverWorkspaceDirs, pickRepoDir, resolveWorkerDir, workerDirs, workspaceRoots } from './worker-directories.js'

const exec = promisify(execFile)
let root: string
let home: string
let project: string
let projects: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'meshonal-workspace-dirs-')))
  home = join(root, 'home')
  project = join(home, 'default')
  projects = join(home, 'projects')
  await Promise.all([mkdir(project, { recursive: true }), mkdir(projects, { recursive: true })])
  vi.stubEnv('HOME', home)
  vi.stubEnv('CODEX_HOME', undefined)
  vi.stubEnv('MESHONAL_WORKER_CODEX_HOME', undefined)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('根目录要由设备显式授权；只上报一级普通目录，不跟随目录、根或被替换的链接', async () => {
  const app = join(projects, 'app'), outside = join(home, 'elsewhere')
  await Promise.all([mkdir(join(app, 'nested'), { recursive: true }), mkdir(join(projects, '.private')), mkdir(outside)])
  await symlink(outside, join(projects, 'redirect'))
  const fixed = await workerDirs(project)
  expect(await discoverWorkspaceDirs([], fixed)).toEqual(fixed)
  await expect(workspaceRoots([home])).rejects.toThrow('--workspace-root')
  const roots = await workspaceRoots([projects, projects])
  const found = await discoverWorkspaceDirs(roots, fixed)
  expect(found.map(dir => dir.label)).toEqual(['~/default', '~/projects/app'])
  expect(await resolveWorkerDir(project, found, found[1]!.id)).toBe(app)
  expect(await resolveWorkerDir(project, found, 'unknown')).toBeUndefined()

  await rename(app, outside + '-app')
  await symlink(outside, app)
  expect(await resolveWorkerDir(project, found, found[1]!.id)).toBeUndefined()
  expect(await discoverWorkspaceDirs(roots, fixed, found)).toEqual(fixed)
  await rename(projects, outside + '-projects')
  await symlink(outside + '-projects', projects)
  expect(await discoverWorkspaceDirs(roots, fixed, found)).toEqual(fixed)
})

it('目录总数兼容旧 Hub，固定目录优先并保留仍有效的 ID；只有真正的检出目录可创建 worktree', async () => {
  await exec('git', ['init', '-b', 'main', projects])
  const saved = join(projects, 'repo')
  await exec('git', ['init', '-b', 'main', saved])
  const extra = join(home, 'exact')
  await Promise.all([mkdir(extra), ...Array.from({ length: 16 }, (_, i) => mkdir(join(projects, `z${i}`)))])
  const fixed = await workerDirs(project, [extra])
  const before = await discoverWorkspaceDirs([projects], fixed)
  expect(before).toHaveLength(16)
  expect(before.slice(0, 2)).toEqual(fixed)
  expect(before.filter(dir => dir.git).map(dir => basename(dir.path))).toEqual(['repo'])
  await mkdir(join(projects, 'a-new'))
  expect((await discoverWorkspaceDirs([projects], fixed, before)).map(dir => dir.id)).toEqual(before.map(dir => dir.id))
  const repo = before.find(dir => dir.path === saved)!
  expect(await resolveWorkerDir(project, before, repo.id, true)).toBe(saved)
  await rm(join(saved, '.git'), { recursive: true })
  expect(await resolveWorkerDir(project, before, repo.id, true)).toBeUndefined()
  expect(await resolveWorkerDir(project, before, repo.id)).toBe(saved)
  await rm(before[3]!.path, { recursive: true })
  const after = await discoverWorkspaceDirs([projects], fixed, before)
  expect(after).toHaveLength(16)
  expect(after.some(dir => basename(dir.path) === 'a-new')).toBe(true)
  expect(after.find(dir => dir.id === repo.id)?.git).toBe(false)
})

it('本机选定的真实路径优先于自动发现，重启时跳过失效、重定向及受保护的路径', async () => {
  const fixed = await workerDirs(project)
  const chosen = join(home, '新项目'), child = join(chosen, 'child'), moved = join(home, 'moved')
  await exec('git', ['init', '-b', 'main', chosen])
  await mkdir(join(child, '.git'), { recursive: true })
  await Promise.all([mkdir(join(home, '.codex')), ...Array.from({ length: 16 }, (_, i) => mkdir(join(projects, `p${i}`)))])
  const before = await discoverWorkspaceDirs([projects], fixed)
  const local = [home, join(home, '.codex'), moved, chosen, child, chosen]
  const after = await discoverWorkspaceDirs([projects], fixed, before, local)
  expect(after).toHaveLength(16)
  expect(after.slice(1, 3).map(d => [d.path, d.git])).toEqual([[chosen, true], [child, false]])
  expect(after.slice(3)).toEqual(before.slice(1, 14))
  expect(await resolveWorkerDir(project, after, after[2]!.id, true)).toBeUndefined()
  expect(await resolveWorkerDir(project, after, after[2]!.id)).toBe(child)
  await rename(chosen, moved)
  await symlink(moved, chosen)
  expect(await resolveWorkerDir(project, after, after[1]!.id)).toBeUndefined()
  const restarted = await discoverWorkspaceDirs([], fixed, [], [chosen, child, join(home, 'deleted'), projects])
  expect(restarted.map(d => d.path)).toEqual([project, projects])
})

it('同一 Worker 下次轮询即上报新增目录，作业在选中的 cwd 执行，失效 ID 和远端路径都不会回退到主项目', async () => {
  const chosen = join(home, 'chosen'), bin = join(home, 'bin'), agent = join(bin, 'probe')
  await Promise.all([mkdir(chosen), mkdir(bin)])
  await writeFile(agent, '#!/bin/sh\npwd -P\n', { mode: 0o700 })
  vi.stubEnv('MESHONAL_WORKER_AGENTS', undefined)
  vi.stubEnv('MESHONAL_LINK_DIR', join(home, 'link'))
  const local = [join(home, 'missing')]
  const chosenId = (await workerDirs(project, [chosen]))[1]!.id
  const stop = new AbortController()
  const polls: Array<{ session: string; dirs: { id: string; label: string }[]; agents: { available: boolean }[] }> = []
  const results = new Map<string, object>()
  let resumeFirst: (() => void) | undefined
  vi.spyOn(transport, 'postTeamJson').mockImplementation(async (_url, action, payload) => {
    const { id } = payload as { id: string }
    if (action === 'heartbeat') {
      // 第一单保持在途，等第二单用新目录完成后再放行。
      if (id === 'j1') await new Promise<void>(resolve => { resumeFirst = resolve })
      return { leaseMs: 30_000 }
    }
    if (action === 'finish') {
      results.set(id, payload)
      if (id === 'j2') resumeFirst?.()
      if (results.size === 4) stop.abort()
    }
    if (action !== 'poll') return { ok: true }
    polls.push(payload as typeof polls[number])
    const n = polls.length
    if (n === 1) local.push(chosen)
    if (n === 3) {
      await rename(chosen, chosen + '-moved')
      await symlink(project, chosen)
      local.push(bin)
    }
    if (n > 4) return { job: null }
    const dir = [undefined, chosenId, chosenId, projects][n - 1]
    return { dirs: [bin], job: { id: 'j' + n, claimId: 'claim', prompt: 'pwd', workspace: 'shared', dir } }
  })
  await runTeamWorker({
    hub: 'http://127.0.0.1', space: 'test', node: 'desktop', token: 'a'.repeat(32), harness: 'probe',
    project, agents: [`probe=${agent}`], dirs: [projects], getLocalDirs: () => local, concurrency: 2,
  }, stop.signal)
  expect(new Set(polls.map(p => p.session)).size).toBe(1)
  expect(polls[0]!.dirs.map(d => d.label)).toEqual(['~/default', '~/projects'])
  expect(polls[1]!.dirs).toEqual([...polls[0]!.dirs, { id: chosenId, label: '~/chosen' }])
  expect(polls[3]!.dirs.map(d => d.label)).toEqual(['~/default', '~/projects', '~/bin'])
  expect(polls[3]!.agents[0]!.available).toBe(false)
  expect(['j1', 'j2', 'j3', 'j4'].map(id => results.get(id))).toMatchObject([
    { status: 'succeeded', result: project },
    { status: 'succeeded', result: chosen },
    { status: 'failed', notStarted: true, result: expect.stringContaining('工作目录已失效') },
    { status: 'failed', notStarted: true, result: expect.stringContaining('工作目录已失效') },
  ])
  expect(results.get('j1')).not.toHaveProperty('notStarted')
})

it('定期复查放在后台：程序半天不答话，派来的活照接', async () => {
  const starts = join(root, 'starts'), gate = join(root, 'gate'), agent = join(home, 'bin', 'echo-acp')
  await mkdir(join(home, 'bin'))
  // 启动时看到 gate 就一直不答话；登记握手和列模型各启动一次
  await writeFile(agent, `#!${process.execPath}
const fs = require('node:fs'), held = fs.existsSync(${JSON.stringify(gate)})
fs.appendFileSync(${JSON.stringify(starts)}, 'x')
const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (held) return
  const { id, method } = JSON.parse(line)
  if (method === 'session/prompt') send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'done' } } } })
  send({ id, result: { protocolVersion: 1, sessionId: 's1', stopReason: 'end_turn' } })
})
`, { mode: 0o700 })
  vi.stubEnv('MESHONAL_WORKER_AGENTS', undefined)
  vi.stubEnv('MESHONAL_LINK_DIR', join(home, 'link'))
  const started = (count: number) => vi.waitFor(async () => expect(await readFile(starts, 'utf8')).toHaveLength(count), { timeout: 5000 })
  const stop = new AbortController(), clock = vi.spyOn(Date, 'now')
  let polls = 0, result: unknown
  vi.spyOn(transport, 'postTeamJson').mockImplementation(async (_url, action, payload) => {
    if (action === 'heartbeat') return { leaseMs: 30_000 }
    if (action === 'finish') { result = payload; stop.abort() }
    if (action !== 'poll') return { ok: true }
    if (++polls === 1) {
      await started(2)
      await writeFile(gate, '')
      clock.mockReturnValue(Date.now() + 10 * 60_000)
    }
    if (polls !== 2) return { job: null }
    await started(3)
    await rm(gate)
    return { job: { id: 'j1', claimId: 'claim', prompt: 'hi', workspace: 'shared' } }
  })
  await runTeamWorker({ hub: 'http://127.0.0.1', space: 'test', node: 'desktop', token: 'a'.repeat(32), harness: 'echo',
    project, agents: [`echo=acp:${agent}`], concurrency: 2 }, stop.signal)
  expect(result).toMatchObject({ status: 'succeeded', result: 'done' })
}, 15_000)

const git = async (cwd: string, ...args: string[]) => (await exec('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])).stdout.trim()
async function repo(name: string) {
  const path = join(home, name)
  await exec('git', ['init', '-b', 'main', path])
  await git(path, 'commit', '--allow-empty', '-m', name)
  return { path, head: await git(path, 'rev-parse', 'HEAD') }
}

it('写代码的作业没指定目录时由设备挑仓库：按基线提交找，缺了先拉一次，仍没有就写明看过哪些目录', async () => {
  const [web, api] = [await repo('web'), await repo('api')]
  const dirs = await workerDirs(project, [web.path, api.path])
  const idOf = (path: string) => dirs.find(dir => dir.path === path)!.id
  expect(await pickRepoDir(project, dirs)).toBe(idOf(web.path))
  expect(await pickRepoDir(api.path, dirs)).toBe(idOf(api.path))
  expect(await pickRepoDir(project, dirs, undefined, api.head)).toBe(idOf(api.path))
  // 指定了目录就只看那一个，不借别的仓库凑数
  await expect(pickRepoDir(project, dirs, idOf(web.path), api.head)).rejects.toThrow(`没有基线提交 ${api.head.slice(0, 8)}（拉取后看过 ~/web）`)

  const clone = join(home, 'clone')
  await exec('git', ['clone', '--quiet', api.path, clone])
  await git(api.path, 'commit', '--allow-empty', '-m', 'next')
  const next = await git(api.path, 'rev-parse', 'HEAD')
  const behind = await workerDirs(project, [clone])
  expect(await pickRepoDir(project, behind, undefined, next)).toBe(behind[1]!.id)
  await expect(pickRepoDir(project, dirs, undefined, 'f'.repeat(40))).rejects.toThrow('看过 ~/web、~/api')
  await expect(pickRepoDir(project, await workerDirs(project), undefined, next)).rejects.toThrow('没有 Git 仓库目录')
})

it('主目录不是仓库也能写代码：只要上报的目录里有一个是，就在那个仓库的 worktree 里做', async () => {
  const app = await repo('app')
  const bin = join(home, 'bin'), agent = join(bin, 'probe')
  await mkdir(bin)
  await writeFile(agent, '#!/bin/sh\ngit rev-parse HEAD\n', { mode: 0o700 })
  vi.stubEnv('MESHONAL_WORKER_AGENTS', undefined)
  vi.stubEnv('MESHONAL_LINK_DIR', join(home, 'link'))
  const stop = new AbortController()
  const modes: string[][] = [], results: Array<{ id: string; result: string }> = []
  vi.spyOn(transport, 'postTeamJson').mockImplementation(async (_url, action, payload) => {
    if (action === 'heartbeat') return { leaseMs: 30_000 }
    if (action === 'finish') {
      results.push(payload as typeof results[number])
      if (results.length === 2) stop.abort()
    }
    if (action !== 'poll') return { ok: true }
    modes.push((payload as { workspaceModes: string[] }).workspaceModes)
    if (modes.length > 2) return { job: null }
    return { job: { id: `w${modes.length}`, claimId: 'claim', prompt: 'x', workspace: 'worktree', ...(modes.length === 2 ? { baseCommit: 'a'.repeat(40) } : {}) } }
  })
  await runTeamWorker({
    hub: 'http://127.0.0.1', space: 'test', node: 'desktop', token: 'a'.repeat(32), harness: 'probe',
    project, agents: [`probe=${agent}`], dirs: [app.path],
  }, stop.signal)
  expect(modes[0]).toEqual(['shared', 'worktree'])
  expect(results).toMatchObject([
    { id: 'w1', status: 'succeeded', result: app.head },
    { id: 'w2', status: 'failed', notStarted: true, result: expect.stringContaining('没有基线提交 aaaaaaaa') },
  ])
})

it('前台 Link 和后台服务都保留可重复的根目录选项', () => {
  const input = ['--hub', 'https://hub.example', '--space', 'u.test', '--node', 'devbox', '--project', project,
    '--workspace-root', projects, '--workspace-root', join(home, 'more')]
  const expected = [projects, join(home, 'more')]
  for (const command of ['link', 'worker', 'install-service']) expect(parseCliArgs([command, ...input]).options.workspaceRoots).toEqual(expected)
  expect(() => parseCliArgs(['serve', '--workspace-root', projects])).toThrow('不适用于')
  const args = buildLinkServiceArgs({ hub: 'https://hub.example', space: 'u.test', node: 'devbox', project, workspaceRoots: expected })
  expect(args.flatMap((value, i) => value === '--workspace-root' ? [args[i + 1]] : [])).toEqual(expected)
})
