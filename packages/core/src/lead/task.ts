import { relative, sep } from 'node:path'
import type { AgentProfile, TaskSpec, WorkflowDefinition } from '../types.js'
import type { ProjectStores } from '../interfaces.js'
import { assertArtifactPath } from '../store/paths.js'
import { intersectWriteScopes, unwritableMessage, unwritableOutputs } from '../engine/scope.js'

function cleanWritePattern(pattern: string): string {
  const cleaned = pattern.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/')
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error('writeScope 必须是空间内的相对路径')
  }
  return cleaned
}

function normalizeTaskWriteScope(
  task: TaskSpec,
  stores: ProjectStores,
  profileScope: string[],
  requirementId?: string,
): string[] | undefined {
  if (task.writeScope === undefined) return undefined
  const cleaned = task.writeScope.map(cleanWritePattern)
  if (!requirementId) return cleaned
  const workspace = relative(stores.projectDir, stores.workspaces.dir(requirementId)).split(sep).join('/')
  const requirementsRoot = relative(stores.projectDir, stores.paths.requirements).split(sep).join('/')
  if (!workspace || workspace.startsWith('..')) return cleaned
  const outputs = (task.outputs ?? []).map((output) => output.path)
  const explicitRepoProfile = profileScope.filter((p) => p !== '**')
  const isProjectScoped = (pattern: string) =>
    pattern === '**'
    || pattern.startsWith('**/')
    || pattern === workspace
    || pattern.startsWith(`${workspace}/`)
    || (Boolean(requirementsRoot) && (pattern === requirementsRoot || pattern.startsWith(`${requirementsRoot}/`)))
    || pattern.startsWith('requirements/')
    || pattern.startsWith('.meshonal/workspaces/')
    || pattern.startsWith('.takt/workspaces/')
  return [...new Set(cleaned.flatMap((pattern) => {
    if (isProjectScoped(pattern)) return [pattern]
    const scoped = `${workspace}/${pattern}`
    // Lead 常按 inputs/outputs 口径写需求存放区内的相对路径（如 cases/case-matrix.json）；
    // 对齐到当前需求目录后再与角色写权限求交，既不越权又能匹配 outputs 与 WriteGuard。
    if (outputs.some((output) => intersectWriteScopes([pattern], [output]).length > 0)) {
      // 带 repo 时若角色写权限也显式包含该目录（如 results/**），同时保留仓库内路径避免工作树写守卫误拦。
      return task.repo && intersectWriteScopes(explicitRepoProfile, [pattern]).length > 0 ? [scoped, pattern] : [scoped]
    }
    if (!task.repo && intersectWriteScopes(profileScope, [pattern]).length === 0
      && intersectWriteScopes(profileScope, [scoped]).length > 0) return [scoped]
    return [pattern]
  }))]
}

export function taskWorkflow(task: TaskSpec, stores: ProjectStores, profiles: Record<string, AgentProfile>, requirementId?: string): { workflow: WorkflowDefinition; profiles: Record<string, AgentProfile> } {
  const profile = Object.hasOwn(profiles, task.role) ? profiles[task.role] : undefined
  if (!profile || task.role === 'lead') throw new Error(`不可派发的角色：${task.role}`)
  if (!task.title?.trim() || !task.instructions?.trim()) throw new Error('任务必须有 title 和 instructions')
  if (task.repo && !stores.config.repos?.some((repo) => repo.id === task.repo)) throw new Error(`仓库不存在：${task.repo}`)
  for (const input of task.inputs ?? []) assertArtifactPath(input)
  for (const output of task.outputs ?? []) {
    assertArtifactPath(output.path)
    if (!['input', 'clarification', 'spec', 'design', 'contract', 'test-plan', 'case', 'task', 'script', 'code-change', 'evidence', 'verdict', 'review', 'report', 'decision', 'knowledge', 'other'].includes(output.kind)) throw new Error(`非法产物类型：${output.kind}`)
    if (output.path === 'lead-notes.md' || output.path.startsWith('reviews/')) throw new Error('任务不能覆盖 Lead 备忘或评审记录')
  }
  const normalizedScope = normalizeTaskWriteScope(task, stores, profile.writeScope, requirementId)
  const effective = intersectWriteScopes(profile.writeScope, normalizedScope)
  if (requirementId && task.outputs?.length) {
    const workspace = relative(stores.projectDir, stores.workspaces.dir(requirementId)).split(sep).join('/')
    const unwritable = unwritableOutputs(task.outputs, workspace, profile.writeScope, normalizedScope)
    if (unwritable.length) throw new Error(unwritableMessage('task', task.role, unwritable, effective, profile.writeScope, normalizedScope))
  }
  // 收窄角色本身，确保评审作者的修改也继承相同边界。
  const scopedProfiles = { ...profiles, [task.role]: { ...profile, writeScope: effective } }
  const workflow: WorkflowDefinition = { id: `task:${task.role}`, title: task.title, version: '1', stages: [], nodes: [{
    id: 'task', kind: 'agent', title: task.title, role: task.role, prompt: task.instructions,
    inputs: task.inputs?.map((path) => ({ path })), outputs: task.outputs, writeScope: effective, repo: task.repo, completion: task.completion,
  }] }
  if (task.review !== false) {
    const review = task.review ?? { reviewers: ['reviewer'], maxRounds: 3 }
    if (!review.reviewers.length || review.reviewers.some((role) => !Object.hasOwn(profiles, role) || role === task.role || role === 'lead')) throw new Error('评审者必须存在且独立于作者')
    if (!Number.isInteger(review.maxRounds) || review.maxRounds < 1) throw new Error('评审轮数必须为正整数')
    if (!task.repo && !task.outputs?.length) throw new Error('默认评审需要声明输出产物或目标仓库')
    const references = [...new Set([...(task.inputs ?? []), ...(review.references ?? [])])]
    for (const path of references) assertArtifactPath(path)
    workflow.nodes.push({ id: 'review', kind: 'review', title: `评审：${task.title}`, needs: ['task'],
      target: task.repo ? { code: { repo: task.repo } } : task.outputs!.map((output) => output.path),
      author: { role: task.role, prompt: task.instructions }, reviewers: review.reviewers.map((role) => ({ role })),
      maxRounds: review.maxRounds, onExhausted: 'human', references,
    })
  }
  return { workflow, profiles: scopedProfiles }
}
