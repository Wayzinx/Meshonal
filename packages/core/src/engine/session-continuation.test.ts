import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, review } from '../dsl.js'
import { setArtifactFinal } from '../store/fs-workspace.js'
import { initProject } from '../store/project.js'
import type { AgentProfile, HarnessAdapter, HarnessRequest, HarnessResult, NodeDef, WorkflowDefinition } from '../types.js'
import { createEngine } from './index.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
const workflow = (nodes: NodeDef[]): WorkflowDefinition => ({ id: 'continuation', title: '续会话', version: '1', stages: [], nodes })
const SPEC = `# 规格\n${'规格全文'.repeat(20)}`
const reply = (pass: boolean, sessionId: string): HarnessResult => ({ ok: true, sessionId,
  finalText: `\`\`\`json\n${JSON.stringify({ checks: [{ id: 'c1', criterion: '报告写明根因', pass, ...(pass ? { evidence: 'reports/r.md' } : {}) }] })}\n\`\`\`` })

async function fixture(run: (req: HarnessRequest, emit: Parameters<HarnessAdapter['run']>[1]) => Promise<HarnessResult>) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-continuation-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '续会话' })).id
  await stores.workspaces.writeArtifact({ ref: { workspace: requirementId, path: 'spec.md' }, content: SPEC, kind: 'input', author: { type: 'system', id: 'fixture' } })
  const calls: HarnessRequest[] = []
  const harness: HarnessAdapter = { id: 'mock', displayName: 'mock', capabilities: { resume: true }, available: async () => ({ ok: true }),
    run: async (req, emit) => { calls.push(req); return run(req, emit) } }
  const profile: AgentProfile = { role: 'dev', title: '开发', description: '', instructions: '完成任务', skills: [], writeScope: ['**'], harness: { harness: 'mock' } }
  const deps = { stores, profiles: { dev: profile }, harnesses: { mock: harness }, knowledge: [] }
  return { stores, requirementId, deps, calls }
}
const node = (extra: Partial<Parameters<typeof agent>[0]> = {}) => agent({ id: 'a', title: '写报告', role: 'dev', prompt: '写报告', inputs: [{ path: 'spec.md' }], completion: ['报告写明根因'], ...extra })

it('没达成完成标准时重试接着原会话，只补发这一轮要做的事，账本记成续用', async () => {
  const { stores, requirementId, deps, calls } = await fixture(async () => reply(calls.length > 1, `s${calls.length}`))
  const state = await createEngine(deps).start({ requirementId, workflow: workflow([node({ retry: { max: 1 } })]) })
  expect(state.status).toBe('succeeded')
  expect(calls.map((call) => call.sessionId)).toEqual([undefined, 's1'])
  expect(calls[0]!.prompt).toContain(SPEC)
  expect(calls[1]!.prompt).toContain('这是同一会话的下一轮')
  expect(calls[1]!.prompt).toContain('上一次失败原因：完成标准未满足：c1')
  expect(calls[1]!.prompt).toContain('spec.md（v1）')
  expect(calls[1]!.prompt).not.toContain(SPEC)
  const resumed = (await stores.runs.getContext(state.runId, 'a')).snapshots.at(-1)!
  expect(resumed.items.find((item) => item.ref === 'spec.md')).toMatchObject({ included: false, reason: '已在原会话历史里，本轮不重发' })
  expect(resumed.items.find((item) => item.source === 'history')).toMatchObject({ title: '续用原会话 s1', included: true })
  expect(resumed.totalTokens).toBeLessThan(resumed.items.reduce((sum, item) => sum + item.tokens, 0))
})

it('人工重试也接着原会话并从失败记录补上原因；之后成功过一次，再因输入变化重跑时开新会话', async () => {
  const { stores, requirementId, deps, calls } = await fixture(async () => reply(calls.length > 1, `s${calls.length}`))
  const definition = workflow([node()])
  const failed = await createEngine(deps).start({ requirementId, workflow: definition })
  expect(failed.nodes.a?.status).toBe('failed')
  expect(failed.nodes.a?.failures?.[0]).toMatchObject({ code: 'completion.unmet', attempt: 1 })
  const retried = await createEngine(deps).retry(failed.runId, definition)
  expect(retried.nodes.a?.status).toBe('succeeded')
  expect(calls[1]).toMatchObject({ sessionId: 's1' })
  expect(calls[1]!.prompt).toContain('上一次失败原因：完成标准未满足：c1')
  retried.nodes.a!.status = 'stale'
  await stores.runs.save(retried)
  const rerun = await createEngine(deps).resume(retried.runId, definition)
  expect(rerun.status).toBe('succeeded')
  expect(calls[2]!.sessionId).toBeUndefined()
  expect(calls[2]!.prompt).toContain(SPEC)
  expect(calls[2]!.prompt).not.toContain('上一次失败原因')
})

it('续聊不重发原本内联的规格，但能读到新的定稿而非工作区草稿', async () => {
  const { stores, requirementId: workspace, deps, calls } = await fixture(async () => reply(calls.length > 1, 's1'))
  const definition = workflow([node()])
  const first = await createEngine(deps).start({ requirementId: workspace, workflow: definition })
  expect(first.nodes.a?.status).toBe('failed')
  expect(calls[0]!.prompt).toContain(SPEC)
  const path = 'spec.md', ref = { workspace, path }, author = { type: 'system' as const, id: 'fixture' }
  const v2 = await stores.workspaces.writeArtifact({ ref, kind: 'input', content: '第二版定稿正文', author })
  await setArtifactFinal(stores, { ...v2, actor: author })
  await stores.workspaces.writeArtifact({ ref, kind: 'input', content: '第三版未批准草稿', author })

  const retried = await createEngine(deps).retry(first.runId, definition)
  expect(retried.nodes.a?.status).toBe('succeeded')
  const call = calls[1]!
  const dir = call.env!.MESHONAL_FROZEN_INPUT_DIR!
  expect(call.sessionId).toBe('s1')
  expect(call.prompt).toContain(`${join(dir, path)}（v2 最终版`)
  expect(call.prompt).not.toContain('第二版定稿正文')
  expect(await readFile(join(dir, path), 'utf8')).toBe('第二版定稿正文')
  expect(await readFile(join(stores.workspaces.dir(workspace), path), 'utf8')).toBe('第三版未批准草稿')
  expect(call.sandbox?.spec.mounts).toContainEqual({ source: dir, target: dir, mode: 'ro' })
})

it('报错类失败重试开新会话，带上失败原因和完整上下文', async () => {
  const { requirementId, deps, calls } = await fixture(async (_req, emit) => {
    if (calls.length > 1) return reply(true, 's2')
    emit({ type: 'started', sessionId: 's1' })
    return { ok: false, finalText: '', error: '解析中间结果时崩了' }
  })
  const state = await createEngine(deps).start({ requirementId, workflow: workflow([node({ retry: { max: 1 } })]) })
  expect(state.status).toBe('succeeded')
  expect(calls[1]!.sessionId).toBeUndefined()
  expect(calls[1]!.prompt).toContain(SPEC)
  expect(calls[1]!.prompt).toContain('上一次失败原因：解析中间结果时崩了')
})

it('原会话续不上时改用新会话重发完整上下文，账本跟着改回全量', async () => {
  const { stores, requirementId, deps, calls } = await fixture(async (req) => {
    if (calls.length === 1) return reply(false, 's1')
    if (req.sessionId) return { ok: false, finalText: '', error: `No conversation found with session ID: ${req.sessionId}` }
    return reply(true, 's3')
  })
  const state = await createEngine(deps).start({ requirementId, workflow: workflow([node({ retry: { max: 1 } })]) })
  expect(state.status).toBe('succeeded')
  expect(calls.map((call) => call.sessionId)).toEqual([undefined, 's1', undefined])
  expect(calls[2]!.prompt).toContain(SPEC)
  expect(calls[2]!.prompt).toContain('上一次失败原因：完成标准未满足：c1')
  const logs = await stores.events.read(state.runId, { nodeId: 'a', types: ['log'] })
  expect(logs.some((event) => String((event.data as { message: string }).message).includes('续接原会话 s1 失败'))).toBe(true)
  const last = (await stores.runs.getContext(state.runId, 'a')).snapshots.at(-1)!
  expect(last.items.find((item) => item.ref === 'spec.md')).toMatchObject({ included: true })
  expect(last.items.some((item) => item.source === 'history')).toBe(false)
  expect(state.nodes.a?.sessionRef).toEqual({ harness: 'mock', sessionId: 's3' })
})

it('评审作者首轮接着写出产物的节点的会话改，之后接着上一轮修改；评审者始终新开会话，意见按条列出不贴 JSON', async () => {
  let reviews = 0
  const root = await mkdtemp(join(tmpdir(), 'meshonal-continuation-review-'))
  roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '评审续会话' })).id
  const calls: HarnessRequest[] = []
  const issue = (id: string) => ({ verdict: 'request_changes', summary: `还差 ${id}`, issues: [{ id, severity: 'major', location: 'spec.md#规则', description: `缺少规则 ${id}`, suggestion: '补一节' }] })
  const harness: HarnessAdapter = { id: 'mock', displayName: 'mock', capabilities: { resume: true, structuredOutput: true }, available: async () => ({ ok: true }), run: async (req) => {
    calls.push(req)
    const workspace = req.env!.MESHONAL_WORKSPACE!
    if (req.env!.MESHONAL_NODE === 'write') {
      await writeFile(join(workspace, 'spec.md'), '初稿')
      return { ok: true, finalText: '写完了', sessionId: 'write-1' }
    }
    if (req.env!.MESHONAL_ROLE === 'r1') return { ok: true, finalText: '', structured: ++reviews < 3 ? issue(`I${reviews}`) : { verdict: 'approve', summary: '通过', issues: [] }, sessionId: `review-${reviews}` }
    const round = Number(/按第 (\d+) 轮/.exec(req.prompt)![1])
    await writeFile(join(workspace, 'spec.md'), `第 ${round} 次修改`)
    return { ok: true, finalText: '', sessionId: `revise-${round}`, structured: { responses: [{ round, reviewer: 'r1', issueId: `I${round}`, action: 'fixed', note: '已补' }] } }
  } }
  const profiles = Object.fromEntries(['author', 'r1'].map((role): [string, AgentProfile] => [role, { role, title: role, description: '', instructions: role, skills: [], writeScope: ['**'], harness: { harness: 'mock' } }]))
  const state = await createEngine({ stores, profiles, harnesses: { mock: harness }, knowledge: [] }).start({ requirementId, workflow: workflow([
    agent({ id: 'write', title: '写规格', role: 'author', prompt: '写规格', outputs: [{ path: 'spec.md', kind: 'spec' }] }),
    review({ id: 'review', title: '评审', needs: ['write'], target: ['spec.md'], author: { role: 'author' }, reviewers: [{ role: 'r1' }], maxRounds: 3, onExhausted: 'fail' }),
  ]) })
  expect(state.status, state.nodes.review?.error).toBe('succeeded')
  const revises = calls.filter((call) => call.env!.MESHONAL_NODE === 'review' && call.env!.MESHONAL_ROLE === 'author')
  expect(revises.map((call) => call.sessionId)).toEqual(['write-1', 'revise-1'])
  expect(revises[0]!.prompt).toContain('这是同一会话的下一轮')
  expect(revises[0]!.prompt).toContain('【r1：request_changes】还差 I1\n- I1（ISS-1） [major] spec.md#规则：缺少规则 I1；建议：补一节')
  expect(revises[0]!.prompt).not.toContain('checkpointId')
  expect(revises[0]!.prompt).not.toContain('人工意见')
  expect(calls.filter((call) => call.env!.MESHONAL_ROLE === 'r1').every((call) => call.sessionId === undefined)).toBe(true)
})
