import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseCliArgs } from './args.js'
import { buildLinkServiceArgs } from './link-service.js'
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

it('前台 Link 和后台服务都保留可重复的根目录选项', () => {
  const input = ['--hub', 'https://hub.example', '--space', 'u.test', '--node', 'devbox', '--project', project,
    '--workspace-root', projects, '--workspace-root', join(home, 'more')]
  const expected = [projects, join(home, 'more')]
  for (const command of ['link', 'worker', 'install-service']) expect(parseCliArgs([command, ...input]).options.workspaceRoots).toEqual(expected)
  expect(() => parseCliArgs(['serve', '--workspace-root', projects])).toThrow('不适用于')
  const args = buildLinkServiceArgs({ hub: 'https://hub.example', space: 'u.test', node: 'devbox', project, workspaceRoots: expected })
  expect(args.flatMap((value, i) => value === '--workspace-root' ? [args[i + 1]] : [])).toEqual(expected)
})
