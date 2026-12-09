import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { AgentProfile, TaskSpec } from '../types.js'
import { initProject } from '../store/project.js'
import { validateAction } from './schema.js'
import { taskWorkflow } from './task.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
const profiles = Object.fromEntries(['author', 'reviewer'].map((role): [string, AgentProfile] => [role,
  { role, title: role, description: '', instructions: '', skills: [], writeScope: ['requirements/**'] }]))
const task: TaskSpec = { role: 'author', title: '编写产物', instructions: '依据输入编写', inputs: ['spec/prd.md', 'evidence/**'],
  outputs: [{ path: 'design.md', kind: 'design' }] }

async function stores() {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-lead-task-')); roots.push(root)
  return initProject(root)
}

it('Lead 任务评审去重合并 inputs 与额外 references，默认评审也带 inputs', async () => {
  const project = await stores()
  const explicit = taskWorkflow({ ...task, review: { reviewers: ['reviewer'], maxRounds: 3, references: ['spec/prd.md', 'contract/api.json'] } }, project, profiles)
  expect(explicit.workflow.nodes[1]).toMatchObject({ kind: 'review', target: ['design.md'],
    references: ['spec/prd.md', 'evidence/**', 'contract/api.json'], maxRounds: 3 })
  expect(taskWorkflow(task, project, profiles).workflow.nodes[1]).toMatchObject({ references: task.inputs })
  expect(taskWorkflow({ ...task, review: false }, project, profiles).workflow.nodes).toHaveLength(1)
})

it.each(['../other.md', '/tmp/other.md', 'manifest.json', 'ref\\outside.md'])('额外参考材料必须通过产物路径校验：%s', async path => {
  const project = await stores()
  expect(() => taskWorkflow({ ...task, review: { reviewers: ['reviewer'], maxRounds: 3, references: [path] } }, project, profiles)).toThrow()
})

it('Lead 工具 schema 接受 references 并拒绝错误类型，保留 review:false', () => {
  const action = { type: 'dispatch_task', task: { ...task, review: { reviewers: ['reviewer'], maxRounds: 3, references: ['ref/**'] } } }
  expect(() => validateAction(action)).not.toThrow()
  expect(() => validateAction({ ...action, task: { ...task, review: false } })).not.toThrow()
  expect(() => validateAction({ ...action, task: { ...task, review: { ...action.task.review, references: [1] } } })).toThrow()
})

it('Lead dispatch_task 用需求内相对路径收窄 writeScope 时自动对齐需求目录，不越权也不把交集算成空数组', async () => {
  const project = await stores()
  project.config.repos = [{ id: 'dataleap_autotest', path: 'repo', defaultBranch: 'main' }]
  const req = await project.workspaces.createRequirement({ id: 'dataleap-7358173628', title: 'OpenAPI 自测' })
  const qaProfiles: Record<string, AgentProfile> = {
    ...profiles,
    'dataleap-openapi-qa': { role: 'dataleap-openapi-qa', title: 'QA', description: '', instructions: '', skills: [], writeScope: ['requirements/**', 'autotest/**'] },
    'code-only': { role: 'code-only', title: 'Dev', description: '', instructions: '', skills: [], writeScope: ['src/**'] },
  }
  const spec: TaskSpec = {
    role: 'dataleap-openapi-qa',
    title: '落实文案裁决',
    instructions: '更新矩阵与用例',
    repo: 'dataleap_autotest',
    outputs: [
      { path: 'cases/case-matrix.json', kind: 'case' },
      { path: 'reports/defect-ledger.json', kind: 'report' },
      { path: 'reports/retest-result.json', kind: 'report' },
    ],
    writeScope: ['cases/case-matrix.json', 'reports/defect-ledger.json', 'reports/retest-result.json', 'autotest/api-tests/test_s14.py'],
    review: false,
  }
  const built = taskWorkflow(spec, project, qaProfiles, req.id)
  expect(built.profiles['dataleap-openapi-qa']!.writeScope).toEqual([
    'requirements/dataleap-7358173628/cases/case-matrix.json',
    'requirements/dataleap-7358173628/reports/defect-ledger.json',
    'requirements/dataleap-7358173628/reports/retest-result.json',
    'autotest/api-tests/test_s14.py',
  ])

  // ./ 与重复斜杠自动规整；带 repo 且角色显式放行同名目录（如 results/**）时保留双侧路径
  const withSharedDir = taskWorkflow({
    ...spec,
    outputs: [{ path: 'results/summary.json', kind: 'report' }],
    writeScope: ['./results//summary.json', 'autotest/api-tests/test_s14.py'],
  }, project, {
    ...qaProfiles,
    'dataleap-openapi-qa': { ...qaProfiles['dataleap-openapi-qa']!, writeScope: ['requirements/**', 'autotest/**', 'results/**'] },
  }, req.id)
  expect(withSharedDir.profiles['dataleap-openapi-qa']!.writeScope).toHaveLength(3)
  expect(withSharedDir.profiles['dataleap-openapi-qa']!.writeScope).toEqual(expect.arrayContaining([
    'requirements/dataleap-7358173628/results/summary.json',
    'results/summary.json',
    'autotest/api-tests/test_s14.py',
  ]))
  expect(() => taskWorkflow({ ...spec, writeScope: ['cases/./case-matrix.json'] }, project, qaProfiles, req.id)).toThrow('相对路径')
  expect(() => taskWorkflow({ ...spec, writeScope: ['.'] }, project, qaProfiles, req.id)).toThrow('相对路径')

  // 角色本身没有 requirements/** 权限时，对齐需求目录后仍被拒绝（不提权）
  expect(() => taskWorkflow({ ...spec, role: 'code-only', writeScope: ['cases/case-matrix.json'] }, project, qaProfiles, req.id))
    .toThrow(/角色 code-only/)

  // 角色本身有写权限但任务 writeScope 收窄掉了产出：报错明确列出角色写权限与任务写范围，不误报角色写权限为 []
  expect(() => taskWorkflow({ ...spec, writeScope: ['autotest/**'] }, project, qaProfiles, req.id))
    .toThrow(/角色 dataleap-openapi-qa（写权限 .*requirements\/\*\*.*）与节点\/任务写范围 .*autotest\/\*\*.* 的交集不含它/)
})
