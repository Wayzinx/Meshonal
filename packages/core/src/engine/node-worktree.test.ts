import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { nodeChanges, repoManager, rewindGit } from '../insights/changes.js'
import { initProject } from '../store/project.js'
import { snapshotWorkflow } from '../store/snapshot.js'
import type { HarnessRequest, NodeState, RunState, WorkflowDefinition } from '../types.js'
import { createEngine } from './index.js'
import { nodeWorktreePath } from './node-worktree.js'
import { previewRewind } from './rewind.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
const runId = 'run-moved', nodeId = 'loop/retest', branch = `takt/${runId}/${nodeId}`
const actor = { type: 'system', id: 'engine' } as const
async function fixture(fromEvent = false) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-moved-')); roots.push(root)
  const old = nodeWorktreePath(join(root, 'old-space/.takt'), runId, nodeId)
  await mkdir(old, { recursive: true })
  const git = async (...args: string[]) => (await rewindGit(old, args)).trim()
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.invalid')
  await git('commit', '--allow-empty', '-m', 'base')
  const base = await git('rev-parse', 'HEAD')
  await git('switch', '-c', branch)
  await writeFile(join(old, 'case.txt'), 'previous round'); await git('add', '.'); await git('commit', '-m', 'retest progress')
  const head = await git('rev-parse', 'HEAD')
  await writeFile(join(old, 'local-only'), 'do not touch')
  const stores = await initProject(join(root, 'new-space'))
  const mirror = join(stores.meshonalDir, 'repos/app'); await mkdir(dirname(mirror), { recursive: true })
  await git('clone', '--mirror', '--', old, mirror)
  // 只能从已迁入的镜像恢复，远端和旧 checkout 都不是执行所需的输入。
  stores.config.repos = [{ id: 'app', path: 'app', url: join(root, 'offline'), defaultBranch: 'main' }]
  const manager = await repoManager(stores)
  const previous = { repo: 'app', path: old, base, branch }
  const ns: NodeState = { id: nodeId, status: 'blocked', attempts: 2, iteration: 2, outputs: [], worktree: fromEvent ? undefined : previous, sessionRef: { harness: 'mock', sessionId: 'old-session' } }
  const workflow: WorkflowDefinition = { id: 'wf', title: 'wf', version: '1', stages: [], nodes: [{ id: 'loop', kind: 'loop', maxIterations: 2, until: () => true, body: [
    { id: 'triage', kind: 'script', run: () => { throw new Error('上游不能重跑') } },
    { id: 'retest', kind: 'agent', needs: ['triage'], repo: 'app', role: 'qa', session: 'resume', prompt: 'retest' },
  ] }] }
  const req = await stores.workspaces.createRequirement({ title: 'migrated run' })
  const state: RunState = { runId, requirementId: req.id, workflowId: 'wf', workflowVersion: '1', startedAt: new Date().toISOString(), status: 'waiting_human', args: {}, expansions: [], nodes: {
    loop: { id: 'loop', status: 'waiting_human', attempts: 1, iteration: 2, outputs: [] },
    'loop/triage': { id: 'loop/triage', status: 'succeeded', attempts: 2, iteration: 2, outputs: [] }, [nodeId]: ns,
  } }
  await stores.runs.create(state, snapshotWorkflow(workflow))
  await stores.events.append(runId, { type: 'worktree.created', actor, nodeId, data: previous })
  await stores.events.append(runId, { type: 'node.started', actor, nodeId, data: { attempt: 2, rewindPoint: { at: state.startedAt, repos: [{ repo: 'app', path: old, head }] } } })
  const expected = nodeWorktreePath(stores.meshonalDir, runId, nodeId)
  const invoke = vi.fn(async (req: HarnessRequest) => {
    expect(req.cwd).toBe(expected); expect(req.sessionId).toBeUndefined()
    expect((await rewindGit(req.cwd, ['rev-parse', 'HEAD'])).trim()).toBe(head)
    return { ok: true, finalText: 'done' }
  })
  const engine = createEngine({ stores, repos: manager, knowledge: [], profiles: { qa: { role: 'qa', title: 'qa', description: '', instructions: '', skills: [], writeScope: ['**'], harness: { harness: 'mock' } } },
    harnesses: { mock: { id: 'mock', displayName: 'mock', capabilities: { resume: true }, available: async () => ({ ok: true }), run: invoke } } })
  return { stores, manager, expected, previous, mirror, invoke, retry: () => engine.retry(runId, workflow, { nodeIds: [nodeId] }) }
}

it.each([false, true])('迁移后的循环节点只从自己的已提交进度恢复，来源为事件：%s', async fromEvent => {
  const f = await fixture(fromEvent)
  expect((await nodeChanges(f.stores, runId, nodeId)).rewindBlocked).toContain('历史工作树')
  expect((await previewRewind(f.stores, runId, nodeId)).blocked).toContain('历史工作树')
  const state = await f.retry()
  expect(state.nodes[nodeId]?.error).toBeUndefined()
  expect(state.status).toBe('succeeded'); expect(f.invoke).toHaveBeenCalledTimes(1)
  expect(state.nodes['loop/triage']?.attempts).toBe(2)
  const tree = state.nodes[nodeId]!.worktree!
  expect(tree).toMatchObject({ path: f.expected, base: f.previous.base, branch: `meshonal/${runId}/${nodeId}` })
  expect((await f.manager.diff(tree.path, tree.base)).files).toContain('case.txt')
  expect(await readFile(join(f.previous.path, 'local-only'), 'utf8')).toBe('do not touch')
  await expect(readFile(join(tree.path, 'local-only'))).rejects.toMatchObject({ code: 'ENOENT' })
  const created = await f.stores.events.read(runId, { types: ['worktree.created'], nodeId })
  expect(created.map(event => (event.data as typeof tree).path)).toEqual([f.previous.path, tree.path])
  expect((await nodeChanges(f.stores, runId, nodeId)).rewindBlocked).toBeUndefined()
})

it.each(['缺少分支', '符号链接', '错误分支'])('%s：不接管目标目录，不启动 harness，不用旧路径计算失败指纹', async issue => {
  const f = await fixture()
  if (issue === '缺少分支') {
    await rewindGit(f.mirror, ['branch', '-D', branch]); await rm(f.previous.path, { recursive: true })
  } else if (issue === '符号链接') {
    await mkdir(dirname(f.expected), { recursive: true }); await symlink(f.previous.path, f.expected)
  } else {
    await mkdir(dirname(f.expected), { recursive: true }); await rewindGit(f.mirror, ['worktree', 'add', f.expected, 'main'])
  }
  const state = await f.retry()
  expect(f.invoke).not.toHaveBeenCalled()
  expect(state.nodes[nodeId]).toMatchObject({ status: 'blocked', worktree: f.previous })
  expect(state.nodes[nodeId]?.error).toContain('不能恢复节点'); expect(state.nodes[nodeId]?.error).toContain(f.expected)
  if (issue === '错误分支') expect((await rewindGit(f.expected, ['branch', '--show-current'])).trim()).toBe('main')
})

it.each([false, true])('迁移后下游节点叠加上游 worktree 时走受管目录或历史分支，不被旧绝对路径拦下（循环体内有新 worktree：%s）', async hasLoopWorktree => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-moved-stack-')); roots.push(root)
  const rid = 'run-moved-stack'
  const oldExecute = nodeWorktreePath(join(root, 'old-space/.takt'), rid, 'execute')
  await mkdir(oldExecute, { recursive: true })
  const git = async (dir: string, ...args: string[]) => (await rewindGit(dir, args)).trim()
  await git(oldExecute, 'init', '-b', 'main')
  await git(oldExecute, 'config', 'user.name', 'Test')
  await git(oldExecute, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(oldExecute, 'a.txt'), 'base\n')
  await git(oldExecute, 'add', '.'); await git(oldExecute, 'commit', '-m', 'base')
  const base = await git(oldExecute, 'rev-parse', 'HEAD')
  const oldBranch = `takt/${rid}/execute`
  await git(oldExecute, 'switch', '-c', oldBranch)
  await writeFile(join(oldExecute, 'a.txt'), 'from-execute\n')
  await git(oldExecute, 'add', '.'); await git(oldExecute, 'commit', '-m', 'execute work')

  const stores = await initProject(join(root, 'new-space'))
  const mirror = join(stores.meshonalDir, 'repos/app'); await mkdir(dirname(mirror), { recursive: true })
  await git(oldExecute, 'clone', '--mirror', '--', oldExecute, mirror)
  stores.config.repos = [{ id: 'app', path: 'app', url: join(root, 'offline'), defaultBranch: 'main' }]
  const manager = await repoManager(stores)

  let retestTree: NodeState['worktree']
  if (hasLoopWorktree) {
    const created = await manager.createWorktree({ repoId: 'app', runId: rid, nodeId: 'loop/retest', base: `refs/heads/${oldBranch}` })
    await writeFile(join(created.path, 'a.txt'), 'from-retest\n')
    retestTree = { repo: 'app', path: created.path, branch: created.branch, base: created.base }
  }

  const workflow: WorkflowDefinition = { id: 'wf', title: 'wf', version: '1', stages: [], nodes: [
    { id: 'execute', kind: 'agent', title: '执行', role: 'qa', repo: 'app', prompt: 'execute' },
    { id: 'loop', kind: 'loop', title: '复测循环', needs: ['execute'], maxIterations: 1, until: () => true, body: [
      { id: 'retest', kind: 'agent', title: '复测', role: 'qa', repo: 'app', prompt: 'retest' },
    ] },
    { id: 'release-check', kind: 'agent', title: '准出检查', needs: ['loop'], role: 'qa', repo: 'app',
      base: hasLoopWorktree ? retestTree!.branch : undefined, prompt: 'release' },
  ] }
  const req = await stores.workspaces.createRequirement({ title: 'migrated downstream' })
  const state: RunState = { runId: rid, requirementId: req.id, workflowId: 'wf', workflowVersion: '1', startedAt: new Date().toISOString(), status: 'failed', args: {}, expansions: [], nodes: {
    execute: { id: 'execute', status: 'succeeded', attempts: 1, outputs: [], worktree: { repo: 'app', path: oldExecute, branch: oldBranch, base } },
    loop: { id: 'loop', status: 'succeeded', attempts: 1, iteration: 1, outputs: [] },
    'loop/retest': { id: 'loop/retest', status: hasLoopWorktree ? 'succeeded' : 'skipped', attempts: hasLoopWorktree ? 1 : 0, iteration: 1, outputs: [], ...(retestTree ? { worktree: retestTree } : {}) },
    'release-check': { id: 'release-check', status: 'blocked', attempts: 1, outputs: [], error: 'worktree 引导失败：Worktree path is outside managed run/node directories' },
  } }
  await stores.runs.create(state, snapshotWorkflow(workflow))

  let observed = ''
  const engine = createEngine({ stores, repos: manager, knowledge: [],
    profiles: { qa: { role: 'qa', title: 'qa', description: '', instructions: '', skills: [], writeScope: ['**'], harness: { harness: 'mock' } } },
    harnesses: { mock: { id: 'mock', displayName: 'mock', available: async () => ({ ok: true }), run: async (request) => {
      observed = await readFile(join(request.cwd, 'a.txt'), 'utf8')
      return { ok: true, finalText: 'ok' }
    } } },
  })
  const retried = await engine.retry(rid, workflow, { nodeIds: ['release-check'] })
  expect(retried.nodes['release-check']?.error).toBeUndefined()
  expect(retried.status).toBe('succeeded')
  expect(observed).toBe(hasLoopWorktree ? 'from-retest\n' : 'from-execute\n')
})

it('迁移后代码评审节点自动恢复上游旧工作树到受管目录，评审与作者修订后保存 diff 均正常', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-moved-review-')); roots.push(root)
  const rid = 'run-moved-review'
  const oldCode = nodeWorktreePath(join(root, 'old-space/.takt'), rid, 'code')
  await mkdir(oldCode, { recursive: true })
  const git = async (dir: string, ...args: string[]) => (await rewindGit(dir, args)).trim()
  await git(oldCode, 'init', '-b', 'main')
  await git(oldCode, 'config', 'user.name', 'Test')
  await git(oldCode, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(oldCode, 'app.ts'), 'export const v = 1\n')
  await git(oldCode, 'add', '.'); await git(oldCode, 'commit', '-m', 'base')
  const base = await git(oldCode, 'rev-parse', 'HEAD')
  const oldBranch = `takt/${rid}/code`
  await git(oldCode, 'switch', '-c', oldBranch)
  await writeFile(join(oldCode, 'app.ts'), 'export const v = 2\n')
  await git(oldCode, 'add', '.'); await git(oldCode, 'commit', '-m', 'code work')

  const stores = await initProject(join(root, 'new-space'))
  const mirror = join(stores.meshonalDir, 'repos/app'); await mkdir(dirname(mirror), { recursive: true })
  await git(oldCode, 'clone', '--mirror', '--', oldCode, mirror)
  stores.config.repos = [{ id: 'app', path: 'app', url: join(root, 'offline'), defaultBranch: 'main' }]
  const manager = await repoManager(stores)

  const workflow: WorkflowDefinition = { id: 'wf', title: 'wf', version: '1', stages: [], nodes: [
    { id: 'code', kind: 'agent', title: '实现', role: 'dev', repo: 'app', writeScope: ['app.ts'], prompt: '实现' },
    { id: 'review', kind: 'review', title: '代码评审', needs: ['code'], target: { code: { repo: 'app' } }, author: { role: 'dev' }, reviewers: [{ role: 'reviewer' }], maxRounds: 2 },
  ] }
  const req = await stores.workspaces.createRequirement({ title: 'migrated code review' })
  await stores.workspaces.writeArtifact({ ref: { workspace: req.id, path: 'tasks/code.diff' }, content: 'diff --git a/app.ts b/app.ts\n', kind: 'code-change', author: { type: 'system', id: 'engine' }, reason: 'initial' })
  const state: RunState = { runId: rid, requirementId: req.id, workflowId: 'wf', workflowVersion: '1', startedAt: new Date().toISOString(), status: 'failed', args: {}, expansions: [], nodes: {
    code: { id: 'code', status: 'succeeded', attempts: 1, outputs: [{ workspace: req.id, path: 'tasks/code.diff', version: 1 }], worktree: { repo: 'app', path: oldCode, branch: oldBranch, base } },
    review: { id: 'review', status: 'failed', attempts: 1, outputs: [], error: 'prev' },
  } }
  await stores.runs.create(state, snapshotWorkflow(workflow))

  const expectedCode = nodeWorktreePath(stores.meshonalDir, rid, 'code')
  let rounds = 0
  let authorCwd = ''
  const engine = createEngine({ stores, repos: manager, knowledge: [],
    profiles: {
      dev: { role: 'dev', title: 'dev', description: '', instructions: '', skills: [], writeScope: ['**'], harness: { harness: 'mock' } },
      reviewer: { role: 'reviewer', title: 'reviewer', description: '', instructions: '', skills: [], writeScope: [], harness: { harness: 'mock' } },
    },
    harnesses: { mock: { id: 'mock', displayName: 'mock', available: async () => ({ ok: true }), run: async (request) => {
      if (request.env!.MESHONAL_ROLE === 'reviewer') {
        rounds++
        return { ok: true, finalText: 'review', structured: rounds === 1
          ? { verdict: 'reject', summary: '改一下', issues: [{ id: 'I1', severity: 'major', description: '改为 3' }] }
          : { verdict: 'approve', summary: '通过', issues: [] } }
      }
      authorCwd = request.cwd
      await writeFile(join(request.cwd, 'app.ts'), 'export const v = 3\n')
      return { ok: true, finalText: 'fixed', structured: { responses: [{ reviewer: 'reviewer', issueId: 'I1', round: 1, action: 'fixed', note: '已改为 3' }] } }
    } } },
  })
  const retried = await engine.retry(rid, workflow, { nodeIds: ['review'] })
  expect(retried.status, JSON.stringify(retried.nodes)).toBe('succeeded')
  expect(authorCwd).toBe(expectedCode)
  expect(retried.nodes.code!.worktree!.path).toBe(expectedCode)
  const diff = (await stores.workspaces.readArtifact({ workspace: req.id, path: 'tasks/code.diff' }))!.toString('utf8')
  expect(diff).toContain('+export const v = 3')
})
