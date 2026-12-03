import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initProject } from '../store/project.js'
import { StewardStore } from './store.js'
import { StewardProposals } from './proposals.js'
import { StewardTools } from './tools.js'
import type { StewardDeps, StewardSpaceDevices } from './contracts.js'

let dir: string | undefined
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

async function setup(devices?: StewardSpaceDevices) {
  dir = await mkdtemp(join(tmpdir(), 'meshonal-steward-devices-'))
  const stores = await initProject(join(dir, 'space'))
  const store = new StewardStore(join(dir, 'steward'))
  const deps: StewardDeps = {
    dataDir: () => join(dir!, 'steward'),
    spaces: async () => [{ id: 'shop', name: '商城研发', dir: stores.projectDir, requirements: 0, active: 0, waiting: 0, failed: 0, members: 1 }],
    open: async () => ({
      id: 'shop', name: '商城研发', dir: stores.projectDir, stores,
      commands: { list: () => [], run: async () => ({ ok: true }) },
      workflows: { get: async () => { throw new Error('unused') }, rollback: async () => undefined },
      devices,
      postToLead: async () => 'm1',
      onChat: () => () => {},
    }),
  }
  const proposals = new StewardProposals(deps, store, 'alice')
  const tools = new StewardTools(deps, store, 'alice', proposals)
  const thread = await store.createThread('test', new Date().toISOString())
  return { tools, ctx: { threadId: thread.id, messageId: 'm-1', proposals: [], delegations: [] } }
}

describe('管家设备池与混合 Agent 协作工具', () => {
  it('未接入设备池时不暴露设备工具，接入后暴露全部 4 个工具', async () => {
    const without = await setup()
    expect((await without.tools.specs()).some(s => s.name === 'list_devices')).toBe(false)

    const devices: StewardSpaceDevices = {
      list: async () => [{
        nodeId: 'mac-studio', displayName: '研发 Mac Studio', platform: 'mac', source: 'link', status: 'online', harness: 'auto',
        tags: ['macos', 'xcode'], maxConcurrency: 3,
        agents: [
          { harness: 'claude-code', transport: 'cli', available: true },
          { harness: 'antigravity', transport: 'acp', available: true },
        ],
      }],
      jobs: async () => [
        { id: 'job-1', nodeId: 'mac-studio', harness: 'claude-code', status: 'succeeded', result: 'ok', changedFiles: ['src/app.ts'] },
        { id: 'job-2', nodeId: 'cloud-1', harness: 'codex', status: 'running' },
      ],
      dispatch: vi.fn(async (input) => ({ jobId: `job-${input.harness}`, nodeId: input.nodeId ?? 'mac-studio', harness: input.harness, status: 'queued' as const })),
      cancel: async () => {},
    }
    const { tools, ctx } = await setup(devices)
    const names = (await tools.specs()).map(s => s.name)
    expect(names).toEqual(expect.arrayContaining(['list_devices', 'list_device_jobs', 'dispatch_device_task', 'fanout_device_tasks']))

    const listed = await tools.call('list_devices', { spaceId: 'shop' }, ctx)
    expect(listed.data).toHaveLength(1)
    expect(listed.citations[0]?.href).toBe('/s/shop/devices')

    const jobs = await tools.call('list_device_jobs', { spaceId: 'shop', status: 'succeeded' }, ctx)
    expect(jobs.data).toEqual([{ id: 'job-1', nodeId: 'mac-studio', harness: 'claude-code', status: 'succeeded', result: 'ok', changedFiles: ['src/app.ts'] }])

    const direct = await tools.call('dispatch_device_task', {
      spaceId: 'shop', harness: 'antigravity', prompt: '排查登录问题', platform: 'mac', tags: ['macos'],
    }, ctx)
    expect(direct.data).toEqual({ jobId: 'job-antigravity', nodeId: 'mac-studio', harness: 'antigravity', status: 'queued' })

    const fanout = await tools.call('fanout_device_tasks', {
      spaceId: 'shop',
      tasks: [
        { title: '前端修改', harness: 'claude-code', prompt: '修改组件' },
        { title: '后端测试', harness: 'codex', prompt: '补充单测', nodeId: 'cloud-1' },
      ],
    }, ctx)
    expect(fanout.data).toMatchObject({ total: 2, dispatched: 2, failed: 0 })
    // 并行扇出默认自动走独立 worktree 隔离
    expect(devices.dispatch).toHaveBeenCalledWith(expect.objectContaining({ harness: 'claude-code', workspace: 'worktree' }))
    expect(devices.dispatch).toHaveBeenCalledWith(expect.objectContaining({ harness: 'codex', nodeId: 'cloud-1', workspace: 'worktree' }))
  })
})
