import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngine, defineWorkflow, initProject, script, type ArtifactContent, type RequirementCreateRequest, type RequirementCreateResponse, type RequirementDetail, type RunDetail, type StewardMessage, type StewardThread, type UserDevicePairing } from '@meshonal/core'
import { expect, it, vi } from 'vitest'
import { createServer, type RunningServer } from './index.js'
import { projectCommands } from './space.js'

type ThreadView = { thread: StewardThread; messages: StewardMessage[] }
type Job = { id: string; claimId: string; prompt: string; sessionKey: string }

async function json<T>(url: string, headers: Record<string, string>, input?: object): Promise<T> {
  const response = await fetch(url, {
    method: input ? 'POST' : 'GET', headers: { ...headers, 'content-type': 'application/json' },
    body: input && JSON.stringify(input),
  })
  const result = await response.json()
  expect(response.status, JSON.stringify(result)).toBe(200)
  return result as T
}

function hub(server: RunningServer) {
  const base = server.url + '/api'
  const api = <T>(path: string, input?: object, user = 'alice') => json<T>(base + path, { 'x-meshonal-user': user }, input)

  // 只模拟 Link 进程。配对、设备能力校验、领取任务和写回会话都走 Hub 的真实 HTTP 接口。
  async function device(name: string, harness: string, dir: string) {
    const pairing = await api<UserDevicePairing>('/me/devices', { displayName: name, platform: 'mac' })
    const endpoint = `${base}/team-worker/v1/${pairing.scope}/${pairing.device.id}/`
    const session = { harness: 'auto', session: `link-${dir}` }
    const { token } = await json<{ token: string }>(endpoint + 'link', {}, { ...session, code: pairing.code })
    const auth = { authorization: `Bearer ${token}` }
    let poll = 0
    const next = async () => (await json<{ job: Job | null }>(endpoint + 'poll', auth, {
      ...session, poll: ++poll, platform: 'mac', maxConcurrency: 1, workspaceModes: ['shared', 'worktree'],
      agents: [{ harness, displayName: harness, available: true, state: 'ready', models: [`model-${dir}`] }],
      dirs: [{ id: dir, label: `~/${dir}`, git: true }],
    })).job
    expect(await next()).toBeNull()
    return {
      runtime: { device: pairing.device.id, harness, dir },
      async claim() {
        let job: Job | null = null
        await expect.poll(async () => (job = await next()), { timeout: 5000 }).not.toBeNull()
        return job!
      },
      async finish(job: Job, text: string, changes?: { gitDiff: string; changedFiles: string[] }) {
        await json(endpoint + 'finish', auth, {
          ...session, ...changes, id: job.id, claimId: job.claimId, status: 'succeeded', result: text, finalText: text, sessionId: `session-${dir}`,
        })
        const path = `/steward/threads/${job.sessionKey}`
        await expect.poll(async () => {
          const { thread, messages } = await api<ThreadView>(path)
          const last = messages.at(-1)
          return thread.status !== 'replying' && last?.role === 'steward' && last.status === 'done'
        }, { timeout: 5000 }).toBe(true)
        return api<ThreadView>(path)
      },
    }
  }
  return { api, device }
}

it('个人跨设备交接只传选中的文字和补丁，团队成员可读取提交的验收标准与实际 DAG 结果', async () => {
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined)
  const root = await mkdtemp(join(tmpdir(), 'meshonal-personal-team-'))
  let server: RunningServer | undefined
  try {
    const stores = await initProject(join(root, 'shop'), { layout: 'space' })
    const members = [{ id: 'alice', name: 'Alice', role: 'owner' }, { id: 'bob', name: 'Bob', role: 'member' }]
    await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'shop' }, members }))
    const acceptance = 'AC-1 导出的文件只包含所选月份的订单。'
    const workflow = defineWorkflow({
      id: 'delivery', title: '交付检查', version: '1', stages: [],
      nodes: [
        script({ id: 'load', title: '读取需求', run: async ctx => ({ data: await ctx.readArtifact('inputs/prd.md') }) }),
        script({ id: 'check', title: '检查验收标准', needs: ['load'], run: async ctx => {
          const prd = ctx.resultOf('load')
          if (typeof prd !== 'string' || !prd.includes(acceptance)) throw new Error('需求缺少验收标准')
        } }),
      ],
    })
    server = await createServer({
      spacesDir: root, port: 0,
      getCommands: live => projectCommands(live, {
        startRun: async ({ requirementId, workflowId }) => {
          if (workflowId !== workflow.id) throw new Error('未绑定交付检查流水线')
          const engine = createEngine({ stores: live, profiles: {}, harnesses: {}, knowledge: [] })
          const run = await engine.start({ requirementId, workflow })
          return { runId: run.runId }
        },
      }),
    })
    const { api, device } = hub(server)
    const first = await device('笔记本', 'claude-code', 'private')
    const second = await device('台式机', 'codex', 'review')
    const secret = '仅本人可见的客户编号 PRIVATE-4821'
    const excerpt = '支持按月份导出订单。'
    const runtimeA = { ...first.runtime, workspace: 'worktree', model: 'model-private', effort: 'high' }
    const { thread: a } = await api<{ thread: StewardThread }>('/steward/threads', { text: secret, runtime: runtimeA })
    const jobA = await first.claim()
    expect(jobA).toMatchObject({ prompt: secret, sessionKey: a.id, harness: 'claude-code', workspace: 'worktree', model: 'model-private', effort: 'high' })
    const patch = 'diff --git a/export.txt b/export.txt\n--- a/export.txt\n+++ b/export.txt\n@@ -1 +1 @@\n-before\n+after\n'
    const original = await first.finish(jobA, `${excerpt}\n私人备注，暂不公开报价。`, { gitDiff: patch, changedFiles: ['export.txt'] })
    const receipt = `/steward/threads/${a.id}/messages/${original.messages.at(-1)!.id}/device-receipt`
    expect(await api(receipt)).toEqual({ status: 'succeeded', workspace: 'worktree', changedFiles: ['export.txt'], patchBytes: Buffer.byteLength(patch) })
    expect(await api(receipt + '?patch=1')).toMatchObject({ patch })
    const other = await fetch(server.url + '/api' + receipt + '?patch=1', { headers: { 'x-meshonal-user': 'bob' } })
    expect(other.status).toBe(404)
    expect(await other.text()).not.toContain('export.txt')
    expect(original.messages[0]?.text).toBe(secret)
    expect(await api('/steward/threads', undefined, 'bob')).toEqual([])
    const denied = await fetch(`${server.url}/api/steward/threads/${a.id}`, { headers: { 'x-meshonal-user': 'bob' } })
    expect(denied.status).toBe(404)
    expect(await denied.text()).not.toContain(secret)

    const transfer = original.messages.at(-1)!.text.split('\n')[0]!
    expect(transfer).toBe(excerpt)
    const runtimeB = { ...second.runtime, readOnly: true }
    const continueOnB = () => json<{ thread: StewardThread }>(server!.url + '/api/steward/threads',
      { 'x-meshonal-user': 'alice', 'idempotency-key': 'device-handoff-key-01' },
      { text: transfer, runtime: runtimeB, attachments: [{ name: 'agent-changes.patch', content: patch }] })
    const [{ thread: b }, replay] = await Promise.all([continueOnB(), continueOnB()])
    expect(replay.thread.id).toBe(b.id)
    expect(b.id).not.toBe(a.id)
    expect(b.runtime).toEqual(runtimeB)
    const jobB = await second.claim()
    expect(jobB).toMatchObject({ prompt: excerpt, inputs: [{ path: 'agent-changes.patch', content: patch }], sessionKey: b.id, harness: 'codex', dir: 'review', workspace: 'shared', readOnly: true })
    for (const key of ['sessionId', 'model', 'effort']) expect(jobB).not.toHaveProperty(key)
    const review = await second.finish(jobB, '订单页增加月份选择器，按所选月份导出 CSV。')
    expect(review.messages.map(m => m.text)).toEqual([excerpt, '订单页增加月份选择器，按所选月份导出 CSV。'])
    const links = (id: string) => `/steward/threads/${id}/handoffs`
    const { item: continued } = await api<{ item: unknown }>(links(a.id), { message: original.messages.at(-1)!.id, to: b.id })
    expect(continued).toMatchObject({ from: a.id, to: b.id })
    for (const privateValue of [secret, '私人备注', a.id, first.runtime.device, 'session-private', 'model-private']) {
      expect(JSON.stringify({ jobB, review })).not.toContain(privateValue)
    }
    expect((await api<ThreadView>(`/steward/threads/${a.id}`)).thread.runtime).toEqual(runtimeA)

    // 与 Web 的「提交到空间」一致，明确发送正文、验收标准和选中的流水线。
    const description = `${review.messages.at(-1)!.text}\n\n## 验收标准\n\n${acceptance}`
    const input: RequirementCreateRequest = { title: '订单按月导出', description, reason: '从个人会话提交', workflowId: workflow.id, start: true, budget: {} }
    const created = await api<RequirementCreateResponse>('/s/shop/requirements', input)
    expect(created.startError).toBeUndefined()
    expect(created.runId).toBeTruthy()
    const { item: submitted } = await api<{ item: unknown }>(links(b.id), { message: review.messages.at(-1)!.id, space: 'shop', requirement: created.requirement.id })
    expect(submitted).toMatchObject({ from: b.id, space: 'shop', requirement: created.requirement.id })
    expect(await api(links(b.id))).toEqual({ items: [submitted, continued] })
    const reqPath = `/s/shop/requirements/${created.requirement.id}`
    const shared = await api<RequirementDetail>(reqPath, undefined, 'bob')
    expect(shared).toMatchObject({ description, primaryWorkflowId: workflow.id, latestRunId: created.runId })
    const prd = await api<ArtifactContent>(reqPath + '/artifact?path=inputs%2Fprd.md', undefined, 'bob')
    expect(prd.content).toBe(description)
    const { run, graph } = await api<RunDetail>(`/s/shop/runs/${created.runId}`, undefined, 'bob')
    expect(run).toMatchObject({ requirementId: shared.id, workflowId: workflow.id, status: 'succeeded', nodes: { load: { status: 'succeeded' }, check: { status: 'succeeded' } } })
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: 'load', to: 'check' }))
    expect(await api('/steward/threads', undefined, 'bob')).toEqual([])
    for (const privateValue of [secret, '私人备注', a.id, b.id, first.runtime.device, second.runtime.device]) {
      expect(JSON.stringify({ shared, run, graph })).not.toContain(privateValue)
    }
  } finally {
    vi.unstubAllEnvs()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)
