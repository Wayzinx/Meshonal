import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Proposal } from '../api.js'
import { initProject } from '../store/project.js'
import { hasPendingRequirementProposal, workflowCreationBlock } from './proposal-guard.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

const proposal = (patch: Partial<Proposal> = {}) => ({ id: 'p1', title: '重试复测', status: 'pending', createdAt: '2026-12-01T00:00:00Z',
  steps: [{ kind: 'command', commandId: 'run.retry', input: { requirementId: 'REQ-1' } }], ...patch })

it.each([
  ['空间总管', (project: string) => join(project, '.meshonal/space-steward')],
  ['单空间个人管家', (project: string) => join(project, '.meshonal/steward/alice')],
  ['多空间个人管家', (project: string) => join(project, '../.steward/alice')],
])('%s的待批提案能拦住续跑，处理后放行', async (_name, dirOf) => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-proposal-guard-')); roots.push(root)
  const stores = await initProject(join(root, 'space'))
  expect(await hasPendingRequirementProposal(stores, 'REQ-1')).toBe(false)
  const dir = join(dirOf(stores.projectDir), 'proposals')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'p1.json'), JSON.stringify(proposal()))
  expect(await hasPendingRequirementProposal(stores, 'REQ-1')).toBe(true)
  expect(await hasPendingRequirementProposal(stores, 'REQ-2')).toBe(false)
  await writeFile(join(dir, 'p1.json'), JSON.stringify(proposal({ status: 'rejected' })))
  expect(await hasPendingRequirementProposal(stores, 'REQ-1')).toBe(false)
})

it('空间总管新建流程的提案没批准前，不能启动这条流程', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-proposal-guard-')); roots.push(root)
  const stores = await initProject(join(root, 'space'))
  const dir = join(stores.meshonalDir, 'space-steward/proposals')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'p1.json'), JSON.stringify(proposal({ steps: [{ kind: 'command', commandId: 'workflow.create', input: { workflowId: 'release' } }] })))
  expect(await workflowCreationBlock(stores, 'release', false)).toMatchObject({ status: 'pending', proposalId: 'p1' })
})
