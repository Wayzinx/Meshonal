import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, gate, review, script } from '../dsl.js'
import { createEngine } from '../engine/index.js'
import type { EngineDeps } from '../interfaces.js'
import type { HarnessRequest, NodeDef, WorkflowDefinition } from '../types.js'
import { initProject } from '../store/project.js'
import { withTestedCode } from './code-state.js'
import { renderPrReceiptMarkdown, verifyPrReceiptBody } from './receipt.js'
import { receiptMismatches, runReceipt } from './run-receipt.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', ...args], { cwd, encoding: 'utf8' }).trim()
const put = async (root: string, path: string, content: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content) }

/** 真的走一遍：绑定仓库里改代码、平台跑用例、交付校验。 */
async function fixture(options: { bare?: boolean; decision?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-receipt-')); roots.push(root)
  const stores = await initProject(root)
  const app = join(root, 'app')
  await put(app, 'src/a.ts', 'export const a = 1\n')
  git(app, 'init', '-q', '-b', 'main'); git(app, 'add', '.'); git(app, 'commit', '-q', '-m', 'base')
  git(app, 'switch', '-q', '-c', 'work')
  await put(app, 'src/a.ts', 'export const a = 2\n'); git(app, 'commit', '-qam', 'change')
  stores.config.repos = [{ id: 'app', path: 'app', defaultBranch: 'main' }]
  await writeFile(join(root, 'meshonal.config.json'), JSON.stringify(stores.config))
  const { id } = await stores.workspaces.createRequirement({ title: '回执' })
  const author = { type: 'human', id: 'pm' } as const
  await stores.workspaces.writeArtifact({ ref: { workspace: id, path: 'spec/spec.md' }, content: '- AC-1：能用', kind: 'spec', author, reason: '需求' })
  await stores.workspaces.writeArtifact({ ref: { workspace: id, path: 'cases/TC-1.json' }, content: JSON.stringify({ id: 'TC-1', covers: ['AC-1'] }), kind: 'case', author, reason: '用例' })
  const harness = { id: 'mock', displayName: 'mock', capabilities: { structuredOutput: true }, available: async () => ({ ok: true }),
    run: async (request: HarnessRequest) => {
      if (request.env!.MESHONAL_NODE === 'code') await put(request.env!.MESHONAL_WORKSPACE!, 'design/a.md', '方案')
      if (request.env!.MESHONAL_NODE === 'decide') await put(request.env!.MESHONAL_WORKSPACE!, 'reports/release-decision.json', JSON.stringify({ decision: options.decision }))
      return { ok: true, finalText: '完成', structured: { verdict: 'approve', issues: [], summary: '没问题' } }
    } }
  const deps: EngineDeps = { stores, knowledge: [], harnesses: { mock: harness }, profiles: Object.fromEntries(['dev', 'reviewer'].map((role) => [role,
    { role, title: role, description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['requirements/**'] }])) }
  const cases = async (workspace: string) => {
    await put(workspace, 'evidence/summary.json', JSON.stringify({ cases: [{ id: 'TC-1', status: 'passed' }] }))
    await put(workspace, 'evidence/TC-1/log.txt', 'ok')
  }
  const nodes: NodeDef[] = [
    agent({ id: 'code', title: '写方案', role: 'dev', prompt: '', outputs: [{ path: 'design/a.md', kind: 'design' }] }),
    review({ id: 'plan', title: '评审方案', needs: ['code'], author: { role: 'dev' }, reviewers: [{ role: 'reviewer', focus: '' }], target: ['design/a.md'], maxRounds: 1, onExhausted: 'fail' }),
    script({ id: 'test', title: '执行用例', needs: ['plan'], outputs: [{ path: 'evidence/**', kind: 'evidence' }],
      run: (ctx) => options.bare ? cases(ctx.workspaceDir) : withTestedCode(ctx, app, () => cases(ctx.workspaceDir)) }),
    gate({ id: 'accept', title: '交付校验', needs: ['test'], inputs: [{ path: 'evidence/**' }], checks: [{ id: 'ac', kind: 'acceptance', evidence: 'platform' }] }),
    ...(options.decision ? [agent({ id: 'decide', title: '给结论', needs: ['accept'], role: 'reviewer', prompt: '', outputs: [{ path: 'reports/release-decision.json', kind: 'verdict' }] })] : []),
  ]
  const run = () => createEngine(deps).start({ requirementId: id, workflow: { id: 'w', title: '交付', version: '1', stages: [], nodes } as WorkflowDefinition })
  return { root, stores, app, id, run }
}

it('校验通过就能出回执：绑定被测的那个提交，数字都来自运行记录', async () => {
  const f = await fixture()
  const state = await f.run()
  expect(state.status).toBe('succeeded')
  const receipt = await runReceipt(f.stores, state.runId)
  const head = git(f.app, 'rev-parse', 'HEAD')
  expect(receipt).toMatchObject({ head, tree: git(f.app, 'rev-parse', 'HEAD^{tree}'), patchId: expect.stringMatching(/^[a-f0-9]{40}$/), requirementId: f.id, runId: state.runId,
    checks: { acTotal: 1, acVerified: 1, testsPassed: 1, reviewPasses: 1, gateEditsClean: true } })
  const body = renderPrReceiptMarkdown(receipt)
  expect(body).toContain('AC 1/1, cross-reviewed, 1 tests green')
  expect(verifyPrReceiptBody(body, head)).toMatchObject({ ok: true })
  expect(await receiptMismatches(f.stores, receipt)).toEqual([])
  expect(await receiptMismatches(f.stores, { ...receipt, checks: { ...receipt.checks, testsPassed: 70 } })).toEqual(['testsPassed：回执写的是 70，运行记录是 1'])
})

it('跑用例时没提交：提交之后内容没变就能出；提交里混进别的改动就不行', async () => {
  const f = await fixture()
  await put(f.app, 'src/b.ts', 'export const b = 1\n')
  const { runId } = await f.run()
  await expect(runReceipt(f.stores, runId)).rejects.toThrow('出不了回执：跑用例时有没提交的改动：先提交，内容不变就不用重跑')
  git(f.app, 'add', '.'); git(f.app, 'commit', '-qm', 'add b')
  const head = git(f.app, 'rev-parse', 'HEAD')
  expect((await runReceipt(f.stores, runId)).head).toBe(head)

  await put(f.app, 'src/c.ts', 'export const c = 1\n'); git(f.app, 'add', '.'); git(f.app, 'commit', '-qm', 'add c')
  await expect(runReceipt(f.stores, runId, git(f.app, 'rev-parse', 'HEAD'))).rejects.toThrow('的内容和跑用例时的不一样')
  // 指定被测的那个提交仍然能出：后来的提交不影响它测过这个事实
  expect((await runReceipt(f.stores, runId, head)).head).toBe(head)
  await expect(runReceipt(f.stores, runId, 'abcdef1')).rejects.toThrow('本机找不到提交 abcdef1')
})

it('缺依据时说明缺什么', async () => {
  const bare = await fixture({ bare: true })
  await expect(runReceipt(bare.stores, (await bare.run()).runId)).rejects.toThrow('没有记下测的是哪个提交')
  const blocked = await fixture({ decision: '不准出' })
  await expect(runReceipt(blocked.stores, (await blocked.run()).runId)).rejects.toThrow('这次运行的结论是不准出')
  await expect(runReceipt(blocked.stores, 'run-none')).rejects.toThrow('运行不存在')
})
