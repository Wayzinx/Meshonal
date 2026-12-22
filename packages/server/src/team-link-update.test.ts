import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject } from '@meshonal/core'
import { createServer } from './index.js'
import { createLinkBundleProvider } from './link-bundle.js'
import { ackTeamNodeUpdate, enqueueTeamJob, pollTeamJob, requestTeamNodeUpdate, matchTeamNodes, teamPresence } from './team-hub.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('team link self-update', () => {
  it('收到升级请求后排空节点不派新任务、下发升级指令并确认完成', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-link-hub-'))
    dirs.push(dir)
    const stores = await initProject(dir, { name: 'upd-space', layout: 'space', spaceId: 'upd' })
    const webDir = join(dir, 'web')
    await mkdir(join(webDir, 'downloads'), { recursive: true })
    const bundleContent = 'export const v = 2;\n'
    const sha256 = createHash('sha256').update(bundleContent).digest('hex')
    await writeFile(join(webDir, 'downloads', 'meshonal-link.mjs'), bundleContent, 'utf8')
    await writeFile(join(webDir, 'downloads', 'meshonal-link.meta.json'), JSON.stringify({ buildId: 'build-v2', sha256, bytes: bundleContent.length }), 'utf8')

    const provider = createLinkBundleProvider(webDir)
    const asset = await provider()
    expect(asset?.buildId).toBe('build-v2')
    expect(asset?.sha256).toBe(sha256)

    const worker = { id: 'mac-1', harness: 'auto', session: 'sess-1' }
    await pollTeamJob(stores, worker, 1, {
      linkVersion: 'build-v1',
      canSelfUpdate: true,
      agents: [{ harness: 'codex', available: true, transport: 'cli' }],
    }, asset)

    // 发起升级请求
    const req = await requestTeamNodeUpdate(stores, 'mac-1', 'build-v2', 'alice')
    expect(req.status).toBe('queued')

    // 排空期间挑设备会避开待升级节点
    expect(await matchTeamNodes(stores, { harness: 'codex' })).toEqual({ matches: [], rejected: [expect.objectContaining({ reason: expect.stringContaining('正在升级 Link') })] })

    // 即使有排队任务，poll 也不会派发，而是下发 update 指令
    await enqueueTeamJob(stores, { id: 'job-1', nodeId: 'mac-1', harness: 'codex', prompt: 'hello', actorId: 'alice' })
    const polled = await pollTeamJob(stores, worker, 2, { linkVersion: 'build-v1', canSelfUpdate: true }, asset)
    expect(polled.job).toBeNull()
    expect(polled.update).toEqual({ buildId: 'build-v2', sha256, bytes: bundleContent.length })

    // 节点回报升级成功，随后恢复接活
    await ackTeamNodeUpdate(stores, worker, 'build-v2', true)
    const presence = await teamPresence(stores)
    expect(presence.get('mac-1')?.linkVersion).toBe('build-v2')
    expect(presence.get('mac-1')?.pendingUpdate).toBeUndefined()

    const resumed = await pollTeamJob(stores, worker, 3, { linkVersion: 'build-v2', canSelfUpdate: true }, asset)
    expect(resumed.job?.id).toBe('job-1')
    expect(resumed.update).toBeUndefined()
  })

  it('通过已认证 /api/team-worker/.../link-bundle 返回最新脚本与校验头', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-link-http-'))
    dirs.push(dir)
    const projectDir = join(dir, 'space')
    const initStores = await initProject(projectDir, { name: 'http-upd', layout: 'space' })
    await writeFile(join(projectDir, 'meshonal.config.json'), JSON.stringify({ ...initStores.config, space: { id: 'httpupd' } }), 'utf8')
    const webDir = join(dir, 'web')
    await mkdir(join(webDir, 'downloads'), { recursive: true })
    const script = 'console.log("fresh-link")\n'
    const sha256 = createHash('sha256').update(script).digest('hex')
    await writeFile(join(webDir, 'downloads', 'meshonal-link.mjs'), script, 'utf8')
    await writeFile(join(webDir, 'downloads', 'meshonal-link.meta.json'), JSON.stringify({ buildId: 'build-99', sha256, bytes: script.length }), 'utf8')

    const token = 'a'.repeat(40)
    const prevNodes = process.env.MESHONAL_TEAM_NODES
    process.env.MESHONAL_TEAM_NODES = JSON.stringify([{ spaceId: 'httpupd', nodeId: 'mac-2', harness: 'auto', token }])
    const server = await createServer({ projectDir, webDir, port: 0 })
    try {
      const response = await fetch(`${server.url}/api/team-worker/v1/httpupd/mac-2/link-bundle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ harness: 'auto', session: 'sess-2' }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('x-meshonal-link-build')).toBe('build-99')
      expect(response.headers.get('x-meshonal-link-sha256')).toBe(sha256)
      expect(await response.text()).toBe(script)
    } finally {
      await server.close()
      if (prevNodes === undefined) delete process.env.MESHONAL_TEAM_NODES
      else process.env.MESHONAL_TEAM_NODES = prevNodes
    }
  })
})
