import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseCliArgs } from './args.js'
import { buildLinkServiceArgs } from './link-service.js'
import * as transport from './team-transport.js'
import { runTeamWorker } from './worker.js'
import { discoverWorkspaceDirs, resolveWorkerDir, workerDirs, workspaceRoots } from './worker-directories.js'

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
    { status: 'failed', result: expect.stringContaining('工作目录已失效') },
    { status: 'failed', result: expect.stringContaining('工作目录已失效') },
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
