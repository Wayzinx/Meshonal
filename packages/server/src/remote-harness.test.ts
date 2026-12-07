import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agent, createEngine, defineWorkflow, initProject, openProject, setArtifactFinal, StewardProposals, StewardStore, StewardTools, type AgentProfile, type HarnessEvent, type ProjectStores } from '@meshonal/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRemoteHarnessResolver, createStewardDeps, enqueueTeamJob, teamJobs, teamNodes } from './index.js'
import { createRouter } from './router.js'
import { TeamAdmissions } from './team-admissions.js'
import { listSpaceDevices, teamDeviceRoutes } from './team-device-routes.js'
import { teamWorkerApi } from './team-hub-http.js'
import type { Handler } from './routes.js'

let root: string

beforeEach(async () => {
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined)
  root = await mkdtemp(join(tmpdir(), 'meshonal-remote-harness-'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function createSpace(id: string) {
  const dir = join(root, id)
  const stores = await initProject(dir)
  await writeFile(join(dir, 'meshonal.config.json'), JSON.stringify({
    ...stores.config,
    space: { id },
    members: [
      { id: 'owner', name: 'Owner', role: 'owner' },
      { id: 'dev', name: 'Dev', role: 'member' },
      { id: 'viewer', name: 'Viewer', role: 'viewer' },
    ],
  }))
  return openProject(dir)
}

function fakeReq(method: string, urlPath: string, bodyObj?: object, headers: Record<string, string> = {}): IncomingMessage {
  const text = bodyObj === undefined ? '' : JSON.stringify(bodyObj)
  const stream = Readable.from(text ? [Buffer.from(text)] : []) as IncomingMessage
  stream.method = method
  stream.url = urlPath
  stream.headers = { 'content-type': 'application/json', ...headers }
  Object.defineProperty(stream, 'socket', { value: { remoteAddress: '127.0.0.1' } })
  return stream
}

function fakeRes() {
  const headers = new Map<string, string>()
  let statusCode = 200
  let payload = ''
  const response = {
    get statusCode() { return statusCode },
    set statusCode(code: number) { statusCode = code },
    setHeader(name: string, value: string) { headers.set(name.toLowerCase(), String(value)) },
    getHeader(name: string) { return headers.get(name.toLowerCase()) },
    writeHead(code: number, extra?: Record<string, string>) {
      statusCode = code
      if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), String(v))
      return response
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) payload += String(chunk)
      return response
    },
  } as unknown as ServerResponse
  return { response, status: () => statusCode, json: <T = unknown>() => (payload ? JSON.parse(payload) : undefined) as T }
}

async function invokeWorker(
  api: ReturnType<typeof teamWorkerApi>,
  space: string,
  node: string,
  action: string,
  payload: object,
  token?: string,
) {
  const path = `/api/team-worker/v1/${space}/${node}/${action}`
  const req = fakeReq('POST', path, payload, token ? { authorization: `Bearer ${token}` } : {})
  const res = fakeRes()
  try {
    await api(req, res.response, new URL(path, 'http://127.0.0.1'))
    return { status: res.status(), data: res.json() }
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500
    return { status, data: { error: error instanceof Error ? error.message : String(error) } }
  }
}

async function invokeDeviceRoute(
  router: ReturnType<typeof createRouter<Handler>>,
  stores: ProjectStores,
  method: string,
  path: string,
  user: string,
  payload?: object,
) {
  const matched = router.match(method, path)
  if (!matched) throw new Error(`route not found: ${method} ${path}`)
  const req = fakeReq(method, path, payload, { 'x-meshonal-user': user })
  const res = fakeRes()
  try {
    const data = await matched.handler({ stores, request: req, response: res.response, url: new URL(path, 'http://127.0.0.1'), params: matched.params })
    return { status: 200, data }
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500
    return { status, data: { error: error instanceof Error ? error.message : String(error) } }
  }
}

describe('多 Agent 设备池、RemoteHarnessAdapter 与管家混合协作', () => {
  it.each(['succeeded', 'failed', 'unexpected-artifact'] as const)('远端多 Agent DAG 作业只写回成功且符合声明的产物：%s', async scenario => {
    const stores = await createSpace('shop')
    const admissions = new TeamAdmissions(join(root, '.meshonal-team-link'), undefined)
    const workerApi = teamWorkerApi(admissions, async (id) => id === 'shop' ? stores : undefined)
    const router = createRouter<Handler>()
    teamDeviceRoutes(router.add, admissions)

    // 1. Owner 生成 auto 多 Agent 配对码，附带设备标签；非法 harness 仍被拒
    const invalid = await invokeDeviceRoute(router, stores, 'POST', '/api/space/devices/link', 'owner', { nodeId: 'bad', harness: 'other' })
    expect(invalid.status).toBe(400)
    const linkRes = await invokeDeviceRoute(router, stores, 'POST', '/api/space/devices/link', 'owner', {
      displayName: '研发 Mac Studio', platform: 'mac', harness: 'auto', tags: ['macos', 'xcode'],
    })
    expect(linkRes.status).toBe(200)
    const invite = linkRes.data as { nodeId: string; harness: string; code: string; tags: string[] }
    expect(invite.harness).toBe('auto')
    expect(invite.tags).toEqual(['macos', 'xcode'])

    // 2. Mac 设备交换长期 token 并上报探测到的 4 个 Agent + 2 并发槽位 + worktree 能力
    const ex = await invokeWorker(workerApi, 'shop', invite.nodeId, 'link', { code: invite.code, harness: 'auto' })
    expect(ex.status).toBe(200)
    const { token } = ex.data as { token: string }
    const agents = [
      { harness: 'claude-code', displayName: 'Claude Code', transport: 'cli', available: true },
      { harness: 'codex', displayName: 'Codex', transport: 'cli', available: true },
      { harness: 'pi', displayName: 'Pi', transport: 'cli', available: true },
      { harness: 'antigravity', displayName: 'Antigravity', transport: 'acp', available: true },
    ]
    const firstPoll = await invokeWorker(workerApi, 'shop', invite.nodeId, 'poll', {
      harness: 'auto', session: 'mac-s1', poll: 1, platform: 'mac', tags: ['apple-silicon'], maxConcurrency: 2,
      workspaceModes: ['shared', 'worktree'], agents,
    }, token)
    expect(firstPoll).toEqual({ status: 200, data: { job: null } })

    // 3. 设备列表与可调度节点列表均正确呈现多 Agent 与标签
    const inventory = await listSpaceDevices(stores, admissions)
    expect(inventory.devices).toHaveLength(1)
    expect(inventory.devices[0]).toMatchObject({
      nodeId: invite.nodeId, displayName: '研发 Mac Studio', platform: 'mac', harness: 'auto',
      status: 'online', maxConcurrency: 2, workspaceModes: ['shared', 'worktree'],
      tags: expect.arrayContaining(['macos', 'xcode', 'apple-silicon']),
    })
    expect(await teamNodes(stores)).toHaveLength(4)

    // 4. 在真实 DAG 引擎中通过 RemoteHarnessAdapter 调度远端 Antigravity（ACP），传输输入、流式事件、写回产出
    const req = await stores.workspaces.createRequirement({ title: '跨机多 Agent 交付' })
    await stores.workspaces.writeArtifact({
      ref: { workspace: req.id, path: 'inputs/prd.md', kind: 'input' },
      content: '# PRD\n用远端 Antigravity 生成设计文档',
      author: { type: 'human', id: 'dev' },
      reason: '提交需求 PRD',
    })
    await setArtifactFinal(stores, { workspace: req.id, path: 'inputs/prd.md', version: 1, actor: { type: 'system', id: 'fixture' } })
    await stores.workspaces.writeArtifact({ ref: { workspace: req.id, path: 'inputs/prd.md' }, kind: 'input', content: '不可派发的 v2 草稿', author: { type: 'system', id: 'fixture' } })
    const profiles: Record<string, AgentProfile> = {
      architect: {
        role: 'architect', title: '架构师', description: '', instructions: '输出设计文档',
        harness: { harness: 'antigravity', target: { locality: 'remote', platform: 'mac', tags: ['apple-silicon'], workspace: 'worktree' } },
        writeScope: ['requirements/**'], skills: [],
      },
    }
    const workflow = defineWorkflow({
      id: 'multi-device', title: '多机流水线', version: '1', stages: [{ id: 'design', title: '设计' }],
      nodes: [
        agent({
          id: 'arch', title: '远端架构设计', stage: 'design', role: 'architect',
          inputs: [{ path: 'inputs/prd.md', kind: 'input', inline: false }],
          outputs: [{ path: 'design.md', kind: 'design' }],
          prompt: '读取 PRD 并写出 design.md',
        }),
      ],
    })
    const engine = createEngine({
      stores,
      profiles,
      harnesses: {},
      knowledge: [],
      resolveRemoteHarness: createRemoteHarnessResolver(stores),
    })

    const runPromise = engine.start({ workflow, requirementId: req.id })
    let claimed: { id: string; claimId: string; harness: string; prompt: string; workspace?: string; inputs?: Array<{ path: string; content: string }>; expectedOutputs?: string[] } | null = null
    let pollSeq = 2
    await vi.waitFor(async () => {
      const res = await invokeWorker(workerApi, 'shop', invite.nodeId, 'poll', {
        harness: 'auto', session: 'mac-s1', poll: pollSeq++, agents, maxConcurrency: 2,
      }, token)
      const job = (res.data as { job: typeof claimed }).job
      if (job) claimed = job
      expect(claimed).not.toBeNull()
    }, { timeout: 5000 })

    expect(claimed!.harness).toBe('antigravity')
    expect(claimed!.workspace).toBe('worktree')
    expect(claimed!.inputs).toEqual([{ path: 'inputs/prd.md', content: '# PRD\n用远端 Antigravity 生成设计文档' }])
    expect(claimed!.prompt).toContain('远端下发输入文件')
    expect(claimed!.prompt).not.toContain('用远端 Antigravity 生成设计文档')
    expect(claimed!.prompt).not.toContain(stores.projectDir)
    expect(claimed!.expectedOutputs).toEqual(['design.md'])

    const streamEvents: HarnessEvent[] = [
      { type: 'started', sessionId: 'agy-s1', model: 'gemini-pro' },
      { type: 'tool_call', tool: 'read_file', input: 'inputs/prd.md', phase: 'end', ok: true },
      { type: 'usage', usage: { inputTokens: 200, outputTokens: 80 } },
    ]
    const evRes = await invokeWorker(workerApi, 'shop', invite.nodeId, 'events', {
      harness: 'auto', session: 'mac-s1', id: claimed!.id, claimId: claimed!.claimId, events: streamEvents,
    }, token)
    expect(evRes).toEqual({ status: 200, data: { ok: true, cancelled: false } })

    const finRes = await invokeWorker(workerApi, 'shop', invite.nodeId, 'finish', {
      harness: 'auto', session: 'mac-s1', id: claimed!.id, claimId: claimed!.claimId,
      status: scenario === 'failed' ? 'failed' : 'succeeded', result: '已完成 design.md', finalText: '已完成 design.md 设计文档',
      sessionId: 'agy-s1', usage: { inputTokens: 200, outputTokens: 80 },
      artifacts: [{ path: 'design.md', content: '# 系统设计\n远端 Antigravity 产出' },
        ...(scenario === 'unexpected-artifact' ? [{ path: 'undeclared.txt', content: '未声明产物' }] : [])],
      changedFiles: ['design.md'],
    }, token)
    expect(finRes.status).toBe(200)

    const run = await runPromise
    if (scenario !== 'succeeded') {
      expect(run.status).toBe('failed')
      for (const path of ['design.md', 'undeclared.txt']) {
        await expect(readFile(join(stores.workspaces.dir(req.id), path))).rejects.toMatchObject({ code: 'ENOENT' })
      }
      return
    }
    expect(run.status, run.nodes.arch?.error).toBe('succeeded')
    expect(run.nodes.arch?.status).toBe('succeeded')
    expect(run.nodes.arch?.usage).toMatchObject({ inputTokens: 200, outputTokens: 80 })
    const written = await readFile(join(stores.workspaces.dir(req.id), 'design.md'), 'utf8')
    expect(written).toContain('远端 Antigravity 产出')
    const events = await stores.events.read(run.runId)
    expect(events.some(e => e.type === 'harness.tool_call')).toBe(true)
  })

  it('多槽位并发与管家混合协作：支持同机并行认领 claude-code/codex、管家直派/扇出与权限校验', async () => {
    const stores = await createSpace('shop')
    const token = 'm'.repeat(43)
    const admissions = new TeamAdmissions(
      join(root, '.meshonal-team-link'),
      JSON.stringify([{ spaceId: 'shop', nodeId: 'cloud-box', harness: 'auto', platform: 'linux', tags: ['cloud', 'gpu'], token }]),
    )
    const workerApi = teamWorkerApi(admissions, async (id) => id === 'shop' ? stores : undefined)
    const agents = [
      { harness: 'claude-code', transport: 'cli', available: true },
      { harness: 'codex', transport: 'cli', available: true },
    ]
    await invokeWorker(workerApi, 'shop', 'cloud-box', 'poll', {
      harness: 'auto', session: 's1', poll: 1, maxConcurrency: 2, workspaceModes: ['shared', 'worktree'], agents,
    }, token)

    // 1. 通过真实 createStewardDeps + StewardTools 验证管家扇出与 viewer 权限拦截
    const registry = new Map([['shop', stores]])
    const devDeps = createStewardDeps({ spacesDir: root, registry, teamAdmissions: admissions }, 'dev')
    const devStore = new StewardStore(devDeps.dataDir('dev'))
    const devTools = new StewardTools(devDeps, devStore, 'dev', new StewardProposals(devDeps, devStore, 'dev'))
    const thread = await devStore.createThread('并行拆分', new Date().toISOString())
    const ctx = { threadId: thread.id, messageId: 'm-1', proposals: [], delegations: [] }

    const fanout = await devTools.call('fanout_device_tasks', {
      spaceId: 'shop',
      tasks: [
        { title: '模块 A', harness: 'claude-code', prompt: '实现模块 A', platform: 'linux', tags: ['gpu'] },
        { title: '模块 B', harness: 'codex', prompt: '实现模块 B' },
      ],
    }, ctx)
    expect(fanout.data).toMatchObject({ total: 2, dispatched: 2, failed: 0 })

    // viewer 只能看设备列表，不能派发任务
    const viewerDeps = createStewardDeps({ spacesDir: root, registry, teamAdmissions: admissions }, 'viewer')
    const viewerStore = new StewardStore(viewerDeps.dataDir('viewer'))
    const viewerTools = new StewardTools(viewerDeps, viewerStore, 'viewer', new StewardProposals(viewerDeps, viewerStore, 'viewer'))
    const vThread = await viewerStore.createThread('查看', new Date().toISOString())
    const vCtx = { threadId: vThread.id, messageId: 'm-v', proposals: [], delegations: [] }
    expect((await viewerTools.call('list_devices', { spaceId: 'shop' }, vCtx)).data).toHaveLength(1)
    await expect(viewerTools.call('dispatch_device_task', { spaceId: 'shop', harness: 'codex', prompt: '越权派发' }, vCtx)).rejects.toThrow('成员权限')

    // 2. 多槽位并发：再排入第 3 个任务，槽位 2/2 满后一次只认领 2 个且第 3 次 poll 返回 null 而不报 409
    await enqueueTeamJob(stores, { id: 'j3', nodeId: 'cloud-box', harness: 'codex', prompt: '任务三', actorId: 'dev', workspace: 'worktree' })
    const p2 = (await invokeWorker(workerApi, 'shop', 'cloud-box', 'poll', { harness: 'auto', session: 's1', poll: 2, maxConcurrency: 2, agents }, token)).data as { job: { id: string; harness: string; workspace?: string } }
    const p3 = (await invokeWorker(workerApi, 'shop', 'cloud-box', 'poll', { harness: 'auto', session: 's1', poll: 3, maxConcurrency: 2, agents }, token)).data as { job: { id: string; harness: string; workspace?: string } }
    const p4 = (await invokeWorker(workerApi, 'shop', 'cloud-box', 'poll', { harness: 'auto', session: 's1', poll: 4, maxConcurrency: 2, agents }, token)).data as { job: null }

    expect([p2.job.harness, p3.job.harness].sort()).toEqual(['claude-code', 'codex'])
    expect(p2.job.workspace).toBe('worktree')
    expect(p3.job.workspace).toBe('worktree')
    expect(p4.job).toBeNull()
    expect((await teamJobs(stores)).filter(j => j.status === 'running')).toHaveLength(2)
    expect((await teamJobs(stores)).filter(j => j.status === 'queued')).toHaveLength(1)
  })
})
