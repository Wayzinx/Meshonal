import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as tcpServer, type AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { driveFile, enableGoalDrive, initProject, parseRoleProfile, selectHarness, updateGoal, type MeshonalConfig, type WorkflowDefinition } from '@meshonal/core'
import { createHarnesses } from '@meshonal/harness'
import { createLiveProject, liveRuntime } from './serve.js'
import { goalDriveAllowlist } from '../goal-drive-scope.js'
import { createRunEngine, type ProjectContext } from '../project.js'
import { runtimeHarnesses, runtimeModels } from '../catalog.js'
import { setLocalSecret } from '@meshonal/core'

const dirs: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-serve-reload-')); dirs.push(dir)
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(dir, 'private/secrets.json'))
  const stores = await initProject(join(dir, 'space'))
  const context: ProjectContext = { stores, workflows: [], providers: {}, knowledge: [],
    harnesses: createHarnesses(), profiles: { dev: { role: 'dev', title: 'dev', description: '', instructions: '', writeScope: [], skills: [], harness: { harness: 'mock' } } },
    plugins: { names: [], providers: {}, harnesses: {}, workflows: [], roles: {}, knowledge: [] } }
  return { context, dir }
}

it('serve 白名单精确匹配空间及需求；同名需求在另一空间、同空间其他需求均不调度或写盘', async () => {
  const { context: allowed } = await fixture()
  const { context: excluded } = await fixture()
  const id = 'demo-req-001'
  const other = `${id}-extra`
  vi.stubEnv('MESHONAL_GOAL_DRIVE_ALLOWLIST', `demo-space/${id}`)
  allowed.stores.config.space = { id: 'demo-space' }
  excluded.stores.config.space = { id: 'other-space' }
  for (const context of [allowed, excluded]) context.stores.config.lead = { harness: { harness: 'mock' } }
  const actor = { type: 'human', id: 'owner' } as const
  for (const [context, requirementId] of [[allowed, id], [allowed, other], [excluded, id]] as const) {
    await context.stores.workspaces.createRequirement({ id: requirementId, title: requirementId })
    await updateGoal(context.stores, requirementId, { objective: '只执行离线回归' }, actor)
    await enableGoalDrive(context.stores, requirementId, {}, actor)
  }
  const denied = [driveFile(allowed.stores, other), driveFile(excluded.stores, id)]
  const before = await Promise.all(denied.map((path) => readFile(path, 'utf8')))
  const called = vi.fn(async () => ({ ok: true, finalText: '```json\n{"reply":"done","actions":[]}\n```' }))
  const notCalled = vi.fn(called)
  allowed.harnesses.mock!.run = called
  excluded.harnesses.mock!.run = notCalled
  const allowedRuntime = await createLiveProject(allowed, undefined, () => {})
  const excludedRuntime = await createLiveProject(excluded, undefined, () => {})
  try {
    allowedRuntime.goalDrive.wake(other)
    excludedRuntime.goalDrive.wake(id)
    await Promise.all([allowedRuntime.goalDrive.tick(), excludedRuntime.goalDrive.tick()])
    expect(called).toHaveBeenCalledTimes(1)
    expect(notCalled).not.toHaveBeenCalled()
    expect(await allowed.stores.runs.list({ requirementId: other })).toEqual([])
    expect(await excluded.stores.runs.list({ requirementId: id })).toEqual([])
    expect(await Promise.all(denied.map((path) => readFile(path, 'utf8')))).toEqual(before)
  } finally { await Promise.all([allowedRuntime.stop(), excludedRuntime.stop()]) }
})

it('serve 白名单拒绝不完整、通配符、空条目、额外路径段；空值为未限制模式', () => {
  expect(goalDriveAllowlist(' ')).toBeUndefined()
  for (const raw of ['demo-space', 'demo-space/*', 'demo-space/', '/req', 'demo-space/req/', 'demo-space/req,']) {
    expect(() => goalDriveAllowlist(raw)).toThrow('MESHONAL_GOAL_DRIVE_ALLOWLIST')
  }
})
it('热更新后同一运行的新节点选新 harness，在途节点仍返回旧结果', async () => {
  const { context } = await fixture()
  let release!: () => void, started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  context.harnesses.mock!.run = async () => { started(); await pending; return { ok: true, finalText: 'old-result' } }
  context.profiles.dev = parseRoleProfile('---\ntitle: dev\n---\n', 'dev')
  context.stores.config.roles = { dev: { harness: 'mock' } }
  const live = liveRuntime(context)
  const req = await context.stores.workspaces.createRequirement({ title: 'hot reload' })
  const workflow: WorkflowDefinition = { id: 'hot', title: 'hot', version: '1', stages: [], nodes: [
    { id: 'first', kind: 'agent', title: 'first', role: 'dev', prompt: 'first' },
    { id: 'second', kind: 'agent', title: 'second', role: 'dev', prompt: 'second', needs: ['first'] },
  ] }
  const running = createRunEngine(live.context).start({ requirementId: req.id, workflow })
  await entered
  const config: MeshonalConfig = { ...context.stores.config, roles: { dev: { harness: 'new-agent' } }, harnesses: [
    { id: 'new-agent', kind: 'cli', command: [process.execPath, '-e', "console.log('new-result')"], available: [process.execPath, '--version'], output: { format: 'text' } },
  ] }
  const prepared = live.prepare(config)
  expect(selectHarness('dev', undefined, { ...live.context, config: live.context.stores.config }).harness).toBe('mock')
  prepared.activate()
  expect(selectHarness('dev', undefined, { ...live.context, config: live.context.stores.config }).harness).toBe('new-agent')
  release()
  const state = await running
  expect(state.status, JSON.stringify(state.nodes)).toBe('succeeded')
  expect(state.nodes.first!.result).toBe('old-result')
  expect(state.nodes.second!.result).toBe('new-result\n')
  const next = live.prepare({ ...config, roles: { dev: { harness: 'mock' } } })
  next.activate()
  expect(selectHarness('dev', undefined, { ...prepared.context, config: prepared.context.stores.config }).harness).toBe('mock')
})
it('停用项不探测且可重新启用；模型目录读取本机来源和 embedding kind', async () => {
  const { context } = await fixture()
  vi.stubEnv('CATALOG_LOCAL_KEY', '')
  await setLocalSecret('CATALOG_LOCAL_KEY', 'synthetic-catalog-local-key')
  context.stores.config.providers = { local: { protocol: 'openai-chat', apiKeyEnv: 'CATALOG_LOCAL_KEY' } }
  context.stores.config.models = { emb: { provider: 'local', id: 'emb', kind: 'embedding', dimensions: 3 } }
  context.stores.config.harnessOverrides = { codex: { disabled: true, command: '/must-not-run' } }
  context.harnesses = createHarnesses({ config: context.stores.config })
  for (const h of Object.values(context.harnesses)) h.available = async () => ({ ok: true })
  expect(context.harnesses.codex).toBeUndefined()
  expect((await runtimeHarnesses(context)).find(h => h.id === 'codex')).toMatchObject({ available: false, reason: '本空间已停用', override: { disabled: true }, command: ['/must-not-run'] })
  expect(runtimeModels(context)).toEqual([expect.objectContaining({ kind: 'embedding', keyPresent: true })])
  context.stores.config.harnessOverrides.codex = { disabled: false, command: '/re-enabled' }
  expect(createHarnesses({ config: context.stores.config }).codex).toBeDefined()
})

it.each(['project', 'spaces'] as const)('真实 serve --%s 进程 PATCH 后新 Lead 使用新 CLI，无需重启并可从群聊回读', async (mode) => {
  const { context, dir } = await fixture()
  const { stores } = context
  stores.config.lead = { harness: { harness: 'mock' } }
  stores.config.workflows = []
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify(stores.config))
  await writeFile(join(stores.meshonalDir, 'mock.json'), JSON.stringify({ steps: [{ match: { role: 'lead' }, structured: { reply: 'before-reload', actions: [] } }] }))
  const req = await stores.workspaces.createRequirement({ title: 'Lead reload' })
  const reservation = tcpServer()
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening')
  const port = (reservation.address() as AddressInfo).port
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('packages/cli/src/index.ts'), 'serve', `--${mode}`, mode === 'spaces' ? dir : stores.projectDir, '--port', String(port), '--json'], {
    // 服务会把本机接成设备：别去探测开发者自己装的 CLI 和账号
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: dir, PATH: '/usr/bin:/bin' },
  })
  let output = '', errors = ''
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { errors += String(chunk) })
  try {
    let url = ''
    await vi.waitFor(() => {
      if (child.exitCode !== null) throw new Error(`serve 提前退出：${errors} ${output}`)
      url = JSON.parse(output).url
      expect(url).toMatch(/^http:/)
    }, { timeout: 8000, interval: 20 })
    const endpoint = (path: string) => url + (mode === 'spaces' ? path.replace(/^\/api/, '/api/s/space') : path)
    const post = (path: string, body: object, method = 'POST') => fetch(endpoint(path), { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await post(`/api/requirements/${req.id}/chat`, { text: '@lead before' })).status).toBe(200)
    await vi.waitFor(async () => {
      expect((await stores.chat.list(req.id)).some(message => message.text === 'before-reload')).toBe(true)
      expect((await stores.runs.list()).every(run => run.status === 'succeeded')).toBe(true)
    }, { timeout: 8000, interval: 20 })
    const before = await (await fetch(endpoint('/api/space/runtime'))).json()
    const replyScript = `console.log(${JSON.stringify('```json\n{"reply":"after-reload","actions":[]}\n```')})`
    const patched = await post('/api/space/runtime', { baseRevision: before.revision, reason: '切换 Lead',
      harnesses: { 'next-lead': { id: 'next-lead', kind: 'cli', command: [process.execPath, '-e', replyScript], available: [process.execPath, '--version'], output: { format: 'text' } } },
      system: { lead: { harness: 'next-lead' } },
    }, 'PATCH')
    expect(patched.status, JSON.stringify(await patched.json())).toBe(200)
    expect((await post(`/api/requirements/${req.id}/chat`, { text: '@lead after' })).status).toBe(200)
    await vi.waitFor(async () => {
      const messages = await stores.chat.list(req.id)
      expect(messages.some(message => message.text === 'after-reload'), JSON.stringify({ messages, runs: await stores.runs.list(), errors })).toBe(true)
    }, { timeout: 8000, interval: 20 })
    expect(child.exitCode).toBeNull()
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited }
  }
}, 20000)
