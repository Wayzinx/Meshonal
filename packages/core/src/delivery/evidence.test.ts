import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, gate, human, script } from '../dsl.js'
import type { EngineDeps } from '../interfaces.js'
import type { GateCheck, GateCheckResult, HarnessRequest, NodeDef, RunState, WorkflowDefinition } from '../types.js'
import { createEngine } from '../engine/index.js'
import { requirementLifecycle } from '../insights/lifecycle.js'
import { runDir } from '../store/paths.js'
import { initProject } from '../store/project.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const put = async (root: string, path: string, content: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content) }
const diff = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`
const results = JSON.stringify({ cases: [{ id: 'TC-1', status: 'passed' }] })

/** 一个需求：AC 和用例都给定，各节点怎么写结果由用例自己决定。 */
async function fixture(write: Record<string, (root: string) => Promise<void>> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-evidence-')); roots.push(root)
  const stores = await initProject(root)
  const requirement = await stores.workspaces.createRequirement({ title: '准出' })
  const author = { type: 'human', id: 'pm' } as const
  await stores.workspaces.writeArtifact({ ref: { workspace: requirement.id, path: 'spec/spec.md' }, content: '- AC-1：能用', kind: 'spec', author, reason: '需求' })
  await stores.workspaces.writeArtifact({ ref: { workspace: requirement.id, path: 'cases/TC-1.json' }, content: JSON.stringify({ id: 'TC-1', covers: ['AC-1'] }), kind: 'case', author, reason: '用例' })
  const harness = { id: 'mock', displayName: 'mock', capabilities: { structuredOutput: true }, available: async () => ({ ok: true }),
    run: async (request: HarnessRequest) => { await write[request.env!.MESHONAL_NODE!]?.(request.env!.MESHONAL_WORKSPACE!); return { ok: true, finalText: '完成', structured: { pass: true, score: 100, message: '复核通过' } } } }
  const deps: EngineDeps = { stores, knowledge: [], harnesses: { mock: harness }, profiles: Object.fromEntries(['dev', 'qa', 'verifier'].map((role) => [role,
    { role, title: role, description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['requirements/**'] }])) }
  const run = (nodes: NodeDef[]): Promise<RunState> => createEngine(deps).start({ requirementId: requirement.id, workflow: { id: 'w', title: '交付', version: '1', stages: [{ id: 'end', title: '准出' }], nodes } as WorkflowDefinition })
  const outcome = async () => (await requirementLifecycle(stores, (await stores.workspaces.getRequirement(requirement.id))!)).outcome
  return { root, stores, requirement, run, outcome }
}

const code = agent({ id: 'code', title: '写代码', role: 'dev', prompt: '', outputs: [{ path: 'tasks/code.diff', kind: 'code-change' }, { path: 'evidence/**', kind: 'evidence', required: false }] })
const evidenceOutputs = [{ path: 'evidence/**', kind: 'evidence' as const }]
const check = (options: Partial<Extract<GateCheck, { kind: 'acceptance' }>> = {}) =>
  gate({ id: 'accept', title: '交付校验', needs: ['test'], inputs: [{ path: 'evidence/**' }], checks: [{ id: 'ac', kind: 'acceptance', ...options }] })
const scripted = script({ id: 'test', title: '执行用例', needs: ['code'], outputs: evidenceOutputs, run: async (ctx) => {
  await put(ctx.workspaceDir, 'evidence/summary.json', results); await put(ctx.workspaceDir, 'evidence/TC-1/log.txt', 'ok')
} })
const writeResults = async (root: string) => { await put(root, 'evidence/summary.json', results); await put(root, 'evidence/TC-1/log.txt', 'ok') }
const writeCode = async (root: string) => put(root, 'tasks/code.diff', diff('src/a.ts', 'new'))
const resultOf = (state: RunState) => (state.nodes.accept!.result as { checks: GateCheckResult[] }).checks[0]!

it('脚本节点跑出来的结果算平台执行，严格模式也通过', async () => {
  const f = await fixture({ code: writeCode })
  const state = await f.run([code, scripted, check({ evidence: 'platform' })])
  expect(state.status).toBe('succeeded')
  expect(resultOf(state)).toMatchObject({ pass: true, evidence: { path: 'evidence/summary.json', by: 'platform', nodeId: 'test' } })
})

it('写代码的角色给自己填结果：默认就不通过，写明是谁在哪个节点写的；any 是明确放开', async () => {
  const nodes = (evidence?: 'any') => [code, agent({ id: 'test', title: '自测', needs: ['code'], role: 'dev', prompt: '', outputs: evidenceOutputs }), check(evidence && { evidence })]
  const f = await fixture({ code: writeCode, test: writeResults })
  const failed = await f.run(nodes())
  expect(failed.status).toBe('failed')
  expect(resultOf(failed)).toMatchObject({ pass: false, message: '交付校验未通过：用例结果是 dev 在「自测」里自己写的，代码也是它写的；请改由脚本节点或另一个角色执行用例', evidence: { by: 'agent', who: 'dev' } })
  const g = await fixture({ code: writeCode, test: writeResults })
  expect((await g.run(nodes('any'))).status).toBe('succeeded')
})

it('另一个角色填的结果默认收、严格模式不收；复核角色不能就是填结果的那个', async () => {
  const test = agent({ id: 'test', title: '实测', needs: ['code'], role: 'qa', prompt: '', outputs: evidenceOutputs })
  const make = () => fixture({ code: writeCode, test: writeResults })
  const passed = await (await make()).run([code, test, check({ role: 'verifier' })])
  expect(resultOf(passed)).toMatchObject({ pass: true, message: '复核通过', evidence: { by: 'agent', who: 'qa' } })
  expect(resultOf(await (await make()).run([code, test, check({ evidence: 'platform' })])).message).toContain('用例结果是 qa 在「实测」里自己写的，平台没有执行过')
  expect(resultOf(await (await make()).run([code, test, check({ role: 'qa' })])).message).toBe('交付校验角色 qa 就是填写用例结果的角色')
})

it('没声明就写进存放区的结果，按运行事件认出是谁写的；认不出的在严格模式下不收', async () => {
  // code 节点没有声明 evidence 产出，偷偷把结果写好；后面没有节点真的执行用例
  const f = await fixture({ code: async (root) => { await writeCode(root); await writeResults(root) } })
  const silent = agent({ ...code, outputs: [{ path: 'tasks/code.diff', kind: 'code-change' }] })
  const idle = script({ id: 'test', title: '空转', needs: ['code'], run: async () => {} })
  const state = await f.run([silent, idle, check()])
  expect(resultOf(state)).toMatchObject({ pass: false, evidence: { by: 'agent', who: 'dev', nodeId: 'code' } })

  const g = await fixture({ code: writeCode })
  await writeResults(g.stores.workspaces.dir(g.requirement.id))
  expect(resultOf(await g.run([silent, idle, check({ evidence: 'platform' })])).message).toContain('用例结果来源不明')
})

it('只写自动化脚本或文档的角色不算写代码的人，可以自己执行用例', async () => {
  const f = await fixture({ code: (root) => put(root, 'tasks/code.diff', diff('tests/a.test.ts', 'new')), test: writeResults })
  const state = await f.run([code, agent({ id: 'test', title: '自动化', needs: ['code'], role: 'dev', prompt: '', outputs: evidenceOutputs }), check()])
  expect(resultOf(state)).toMatchObject({ pass: true })
})

it('用例跑完之后又改了产品代码：判过期，列出改了什么；只改测试不算', async () => {
  const fix = (path: string) => agent({ id: 'fix', title: '再改一处', needs: ['test'], role: 'dev', prompt: '', outputs: [{ path: 'tasks/fix.diff', kind: 'code-change' }] , goal: path })
  for (const [path, stale] of [['src/b.ts', true], ['src/b.test.ts', false]] as const) {
    const f = await fixture({ code: writeCode, fix: (root) => put(root, 'tasks/fix.diff', diff(path, 'fix')) })
    const state = await f.run([code, scripted, fix(path), { ...check(), needs: ['fix'] }])
    expect(resultOf(state).pass).toBe(!stale)
    if (stale) expect(resultOf(state).message).toBe('交付校验未通过：这份用例结果产出之后，又改了 src/b.ts，需要重跑用例')
  }
})

it('改动扫描：默认只列出；enforce 时强规则命中不通过', async () => {
  for (const mode of ['observe', 'enforce', 'off'] as const) {
    const f = await fixture({ code: writeCode })
    f.stores.config.guard = { gateEdit: { mode } }
    const scan = script({ id: 'scan', title: '放好扫描结果', needs: ['test'], run: async (ctx) => {
      await put(runDir(f.stores.meshonalDir, ctx.runId), 'gate-edit/dev/T1/code.json', JSON.stringify({ findings: [{ rule: 'T1', label: '', path: 'a.test.ts', excerpt: '' }, { rule: 'T4', label: '', path: 'a.ts', excerpt: '' }] }))
    } })
    const state = await f.run([code, scripted, scan, { ...check(), needs: ['scan'] }])
    expect(resultOf(state).pass).toBe(mode !== 'enforce')
    if (mode === 'off') expect(resultOf(state).gateEdits).toBeUndefined()
    else expect(resultOf(state).gateEdits).toMatchObject({ total: 2, strong: 1 })
    if (mode === 'enforce') expect(resultOf(state).message).toContain('改动扫描命中强规则：T1 删跳测试 ×1（a.test.ts）')
  }
})

const decide = (role: string) => agent({ id: 'decide', title: '准出判断', stage: 'end', needs: ['test'], role, prompt: '', inputs: [{ path: 'evidence/*.json', required: false }], outputs: [{ path: 'reports/release-decision.json', kind: 'verdict' }] })
const writeDecision = (root: string) => put(root, 'reports/release-decision.json', JSON.stringify({ decision: '准出', reason: '都过了' }))

it('准出依据：结论和执行结果出自同一个角色是 self，另一个角色是 other，平台执行是 platform，没引用结果是 none', async () => {
  const byAgent = agent({ id: 'test', title: '实测', needs: ['code'], role: 'qa', prompt: '', outputs: evidenceOutputs })
  const claimed = JSON.stringify({ cases: [{ id: 'TC-1', status: 'passed' }], gitHead: 'ABCDEF1234' })
  for (const [test, role, level] of [[byAgent, 'qa', 'self'], [byAgent, 'verifier', 'other'], [scripted, 'verifier', 'platform'], [script({ id: 'test', title: '空转', needs: ['code'], run: async () => {} }), 'verifier', 'none']] as const) {
    const f = await fixture({ code: writeCode, test: async (root) => { await writeResults(root); await put(root, 'evidence/summary.json', claimed) }, decide: writeDecision })
    expect((await f.run([code, test, decide(role)])).status).toBe('succeeded')
    const { release } = await f.outcome()
    expect(release).toMatchObject({ verdict: 'pass', source: 'artifact', basis: { level } })
    expect(release!.basis!.evidence).toEqual(level === 'none' ? [] : [expect.objectContaining({ path: 'evidence/summary.json', by: level === 'platform' ? 'platform' : 'agent', ...(level === 'platform' ? {} : { claimedCommit: 'ABCDEF1234' }) })])
  }
})

it('人工签字没有引用文件，依据取这次运行的用例汇总', async () => {
  const f = await fixture({ code: writeCode })
  const sign = human({ id: 'sign', title: '签字', stage: 'end', needs: ['test'], ask: '同意吗', form: 'approve' })
  const engine = createEngine({ stores: f.stores, knowledge: [], harnesses: {}, profiles: {} })
  const workflow = { id: 'w', title: '', version: '1', stages: [{ id: 'end', title: '准出' }], nodes: [{ ...scripted, needs: [] }, sign] } as WorkflowDefinition
  const waiting = await engine.start({ requirementId: f.requirement.id, workflow })
  await f.stores.attention.answer(`${waiting.runId}:sign`, { decision: 'approve', by: { type: 'human', id: 'lead' } })
  await engine.resume(waiting.runId, workflow)
  expect((await f.outcome()).release).toMatchObject({ verdict: 'pass', source: 'signoff', basis: { level: 'platform', evidence: [{ by: 'platform', nodeId: 'test' }] } })
})
