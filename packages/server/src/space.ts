import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { bindCrudServices, systemWrite, type CommandHandlers, type EngineDeps, type MeshonalConfig as Config } from '@meshonal/core'
import { projectCommands as baseProjectCommands } from './commands.js'
import { convertWorkflow, createWorkflow, discardWorkflow, draftWorkflow } from './workflow-routes.js'
import { spaceLock } from './space-lock.js'
import { randomUUID } from 'node:crypto'
import { assertRequirementId, FsEventStore, requirementGroup, requirementLifecycle, isBtwRun, spaceNeeds, type NeedRequirement, type RequirementGroup, listSkills, loadProfiles, openProject, roleHarness, validateScheduling, type Actor, type ProjectStores, type RepoBinding, type SpaceDetail, type SpaceFile, type SpaceMember, type SpaceSummary, type MeshonalConfig } from '@meshonal/core'
import { knowledgeRisks } from '@meshonal/knowledge'
import { createRepoManager } from '@meshonal/sandbox'
import { createWorkflowStore, type WorkflowStore } from '@meshonal/workflow-source'
import { HttpError, safeId, text } from './http.js'

const execute = promisify(execFile)

export async function discoverSpaces(dir: string): Promise<ProjectStores[]> {
  const spaces: ProjectStores[] = []
  for (const entry of (await readdir(resolve(dir), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const root = resolve(dir, entry.name)
    try { await access(join(root, 'meshonal.config.json')) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    try {
      const stores = await openProject(root)
      const id = spaceId(stores)
      if (spaces.some(space => spaceId(space) === id)) continue
      spaces.push(stores)
    } catch {
      // 一个空间损坏不能阻断其他空间；目录保持原样，修复配置后会重新发现。
      continue
    }
  }
  const ids = spaces.map(spaceId)
  if (new Set(ids).size !== ids.length) throw new Error('空间 ID 重复')
  return spaces
}
// 归档目录名带 @时间戳；没写 space.id 的老空间按原目录名算 ID，否则归档列表和恢复都会被这个 @ 挡住。
export const spaceId = (stores: ProjectStores): string => safeId(stores.config.space?.id ?? basename(stores.projectDir).replace(/@\d{8}-\d{6}$/, ''))
export const workflowWritePaths = (stores: ProjectStores) => [`${relative(stores.projectDir, stores.paths.workflows)}/**`, '.meshonal/workflow-revisions/**', '.meshonal/space-events.jsonl*']
const workflowWrite = (stores: ProjectStores) => <T>(fn: () => Promise<T>) => systemWrite(stores.projectDir, workflowWritePaths(stores), fn)
/** 编辑器路由用：调用方自己包 systemWrite，只有订阅轮询由 store 内部受控。 */
export function workflowSource(stores: ProjectStores) {
  return createWorkflowStore({ dir: stores.paths.workflows, historyDir: join(stores.meshonalDir, 'workflow-revisions'), gitCommit: false, guard: workflowWrite(stores) })
}
// 管家、Lead、空间概览随时会读写 workflow：读默认不补记修订，写一律走受控写入，否则运行中节点的守卫会把这些修订算成它越界。
export function workflowStore(stores: ProjectStores): WorkflowStore {
  const store = workflowSource(stores), guard = workflowWrite(stores)
  return {
    ...store,
    get: (id, options = {}) => options.record ? guard(() => store.get(id, options)) : store.get(id, { record: false }),
    list: (options = {}) => options.record ? guard(() => store.list(options)) : store.list({ record: false }),
    edit: (id, request) => guard(() => store.edit(id, request)),
    replaceSource: (id, request) => guard(() => store.replaceSource(id, request)),
    rollback: (id, rev, author, reason) => guard(() => store.rollback(id, rev, author, reason)),
    setLayout: (id, layout) => guard(() => store.setLayout(id, layout)),
  }
}
export const repoManager = (stores: ProjectStores) => createRepoManager({ projectDir: stores.projectDir, meshonalDir: stores.meshonalDir, repos: stores.config.repos ?? [] })
export async function spaceSummary(stores: ProjectStores): Promise<SpaceSummary> {
  const allRequirements = await stores.workspaces.listRequirements()
  const requirements = allRequirements.filter((item) => item.status !== 'archived')
  const runs = await stores.runs.list()
  const lastActivityAt = [...allRequirements.map(item => item.updatedAt), ...runs.map(run => run.endedAt ?? run.startedAt)].sort().at(-1)
  const attention = (await stores.attention.list({ pending: true })).filter((item) => requirements.some((req) => req.id === item.requirementId))
  // 与总览（read-model 的需求摘要）同口径；存下来的 status 可能还没跟上
  const states = await Promise.all(requirements.map(async (req): Promise<NeedRequirement> => {
    const own = runs.filter((run) => run.requirementId === req.id)
    const { status, outcome, goal, primary } = await requirementLifecycle(stores, req, { runs: own })
    const latest = own.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId)).slice(-1)
    return { ...req, status, outcome, goal, primaryRunId: primary.primaryRun?.runId, recentRuns: latest.map((run) => ({ runId: run.runId, status: run.status, startedAt: run.startedAt, kind: isBtwRun(run) ? 'task' : 'workflow' })) }
  }))
  const id = spaceId(stores)
  const needs = await spaceNeeds({ id, stores }, { requirements: states, attention }, new Date(), knowledgeRisks)
  const count = (group: RequirementGroup) => states.filter((item) => requirementGroup(item) === group).length
  return { pendingAttention: attention.length, needs: needs.length, lastActivityAt, id, ...stores.config.project, requirements: requirements.length, active: count('active'), blocked: count('blocked') }
}
const syncErrorFile = (stores: ProjectStores, id: string) => join(stores.meshonalDir, 'repos', `${id}.sync-error.json`)
/** 记下最近一次同步失败的原因（message 为空表示成功，清掉）；列表据此显示"同步失败"和原因，刷新后也还在。 */
export async function recordRepoSync(stores: ProjectStores, id: string, message?: string): Promise<void> {
  if (message) await atomicWrite(syncErrorFile(stores, id), JSON.stringify({ at: new Date().toISOString(), message }) + '\n')
  else await rm(syncErrorFile(stores, id), { force: true })
}
export async function spaceDetail(stores: ProjectStores): Promise<SpaceDetail> {
  const profiles = await loadProfiles(stores.paths)
  const repos = await Promise.all((stores.config.repos ?? []).map(async (repo) => {
    const path = repo.url ? join(stores.meshonalDir, 'repos', repo.id) : resolve(stores.projectDir, repo.path)
    const failed = await readFile(syncErrorFile(stores, repo.id), 'utf8').then((text) => (JSON.parse(text) as { message: string }).message, () => undefined)
    const ready = await access(path).then(() => true, () => false)
    if (!ready) return failed ? { ...repo, status: 'error' as const, message: failed } : { ...repo, status: 'missing' as const }
    try {
      const ref = `${repo.url ? 'refs/remotes/origin/' : 'refs/heads/'}${repo.defaultBranch}^{commit}`
      const { stdout } = await execute('git', ['rev-parse', '--verify', '--end-of-options', ref], { cwd: path })
      return { ...repo, status: failed ? 'error' as const : 'ready' as const, head: stdout.trim(), ...(failed ? { message: failed } : {}) }
    } catch { return { ...repo, status: 'error' as const, message: failed ?? '仓库或默认分支不可读取，请同步仓库' } }
  }))
  const runs = await stores.runs.list()
  return { ...await spaceSummary(stores), members: stores.config.members ?? [], repos, skills: await listSkills(stores.paths.skills),
    agents: Object.values(profiles).map(({ role, title, description, writeScope }) => ({ role, title, description, writeScope, harness: roleHarness(role, { config: stores.config, profiles })?.harness })),
    workflows: (await workflowStore(stores).list()).map((item) => ({ ...item, runs: runs.filter((run) => run.workflowId === item.id).length })),
    knowledge: (stores.config.knowledge ?? []).map(({ id, kind }) => ({ id, kind, description: '' })) }
}

export { auditKnowledge as auditSpace, changeKnowledgeConfig as changeConfig, writeFileAtomic as atomicWrite } from '@meshonal/core'
import { auditKnowledge as auditSpace, changeKnowledgeConfig as changeConfig, writeFileAtomic as atomicWrite } from '@meshonal/core'
const validId = (id: string) => { try { assertRequirementId(id); return true } catch { return false } }
export function members(value: unknown): SpaceMember[] {
  if (!Array.isArray(value)) throw new HttpError(400, 'members 必须是数组')
  // 成员 ID 和需求 ID 同一套字符规则（会进请求头、审计和路径）；报成员自己的错，一次列出全部不合规的，免得逐个试
  const invalid = value.map((member: Record<string, unknown> | null) => member?.id).filter((id): id is string => typeof id === 'string' && id.trim() !== '' && !validId(id))
  if (invalid.length) throw new HttpError(400, `非法成员 ID：${invalid.join('、')}。成员 ID 只能用字母、数字和 . _ -，并以字母或数字开头；中文名请写在显示名（name）里`)
  const result = value.map((member: Record<string, unknown>) => {
    if (!member || typeof member !== 'object' || !['owner', 'maintainer', 'member', 'viewer'].includes(String(member.role))) throw new HttpError(400, '成员角色不合法')
    return { id: safeId(text(member.id, 'id')), name: text(member.name, 'name'), role: member.role as SpaceMember['role'],
      ...(member.duties === undefined ? {} : { duties: stringList(member.duties, 'duties') }),
      ...(member.email === undefined ? {} : { email: text(member.email, 'email') }) }
  })
  if (new Set(result.map((member) => member.id)).size !== result.length) throw new HttpError(400, '成员 ID 重复')
  return result
}
/** 前端绑定表单用同一条规则（repos-tab.tsx 的 REPO_ID）。 */
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
// 远程地址的形态：https / ssh / git / file 协议、scp 写法 user@host:path，或本机已有仓库的绝对路径（镜像它）
const REMOTE = /^(?:(?:https?|ssh|git|file):\/\/\S+|[\w.-]+@[\w.-]+:\S+|\/.+)$/
function remoteUrl(url: string): void {
  if (!REMOTE.test(url)) throw new HttpError(400, `远程地址不合法：${url}。请填 https://、ssh://、git://、file:// 开头的地址或 git@主机:路径；本机已有的仓库请改用"本地目录"`)
}
/**
 * 新绑定或改了地址的仓库在写入前检查：远程地址只看形态（可达性要联网，同步时会报出具体原因）；
 * 本地目录必须是已有 git 仓库的根目录，并且有默认分支。
 */
export async function checkRepoSource(stores: Pick<ProjectStores, 'projectDir'>, repo: RepoBinding): Promise<void> {
  if (repo.url !== undefined) return remoteUrl(repo.url)
  const dir = resolve(stores.projectDir, repo.path)
  let top: string
  try { top = (await execute('git', ['rev-parse', '--show-toplevel'], { cwd: dir })).stdout.trim() } catch { throw new HttpError(400, `本地目录不存在或不是 git 仓库：${repo.path}`) }
  if (resolve(top) !== await realpath(dir)) throw new HttpError(400, `${repo.path} 在另一个 git 仓库里，请填仓库根目录：${top}`)
  try { await execute('git', ['rev-parse', '--verify', '--end-of-options', `refs/heads/${repo.defaultBranch}^{commit}`], { cwd: dir }) } catch { throw new HttpError(400, `本地仓库没有默认分支 ${repo.defaultBranch}，请检查分支名`) }
}
export function repoBinding(value: Record<string, unknown>): RepoBinding {
  const id = text(value.id, 'id')
  if (!REPO_ID.test(id)) throw new HttpError(400, `仓库 id 不合法：${id}。只能用字母、数字、短横线和下划线，并以字母或数字开头`)
  const repo: RepoBinding = { id, path: text(value.path, 'path'), defaultBranch: text(value.defaultBranch, 'defaultBranch') }
  if (repo.defaultBranch.startsWith('-') || /[\s~^:?*\[\\]/.test(repo.defaultBranch) || repo.defaultBranch.includes('..')) throw new HttpError(400, 'defaultBranch 不合法')
  for (const key of ['url', 'purpose', 'description', 'bootstrap'] as const) if (value[key] !== undefined) repo[key] = text(value[key], key)
  if (value.share !== undefined) {
    repo.share = stringList(value.share, 'share')
    if (repo.share.some((path) => path.startsWith('/') || path.includes('\\') || path.split('/').includes('..'))) throw new HttpError(400, 'share 必须是仓库内相对路径')
  }
  return repo
}
export async function spaceFile(stores: ProjectStores, kind: string | null, name: string | null): Promise<SpaceFile> {
  if (kind !== 'skill' && kind !== 'agent') throw new HttpError(400, 'kind 必须是 skill 或 agent')
  const key = safeId(text(name, 'name'))
  const root = kind === 'skill' ? stores.paths.skills : stores.paths.agents
  const file = kind === 'skill' ? join(root, key, 'SKILL.md') : join(root, key.endsWith('.md') ? key : `${key}.md`)
  // 逐段拒绝符号链接，防止在线编辑逃出空间资产目录。
  const full = resolve(file)
  const ancestors: string[] = []
  const project = resolve(stores.projectDir)
  const boundary = relative(project, full).startsWith('..') ? resolve(root) : project
  for (let current = full; current !== boundary && dirname(current) !== current; current = dirname(current)) ancestors.push(current)
  for (const part of ancestors) {
    try { if ((await lstat(part)).isSymbolicLink()) throw new HttpError(400, '资产路径不能包含符号链接') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  let content = ''
  try { content = await readFile(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return { kind, name: key, path: relative(stores.projectDir, file), content }
}

function stringList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) throw new HttpError(400, `${name} 必须是非空字符串数组`)
  return value
}

export function attachCrudServices(stores: ProjectStores): void {
  bindCrudServices(stores, {
    workflowEdit: async (id, baseRev, edits, context) => {
      const result = await workflowStore(stores).edit(id, { baseRev, edits, author: context.actor, reason: context.reason })
      if ('error' in result) throw new HttpError(result.error === 'conflict' ? 409 : 400, JSON.stringify(result))
      return result
    },
    workflowConvert: (id, context) => convertWorkflow(stores, id, { reason: context.reason! }, context.actor),
    workflowCreate: ({ workflowId, ...rest }, context) => createWorkflow(stores, { id: workflowId, ...rest }, context.actor, context.reason!),
    workflowDraft: ({ workflowId, ...rest }) => draftWorkflow(stores, { id: workflowId, ...rest }),
    workflowDiscard: (id, context) => discardWorkflow(stores, id, context.actor, context.reason!),
    configPatch: (patch, context) => patchConfig(stores, patch, context.actor, context.reason!),
  })
}
export function projectCommands(stores: ProjectStores, handlers: CommandHandlers = {}, runtime?: EngineDeps) {
  attachCrudServices(stores)
  return baseProjectCommands(stores, handlers, runtime)
}
/** 改空间配置时要向写权限守卫登记的路径：配置文件本身（含临时文件与锁）和空间审计日志。 */
export const CONFIG_WRITE_PATHS = ['meshonal.config.json*', '.meshonal/space-events.jsonl*']
/** 配置补丁能改的顶层键，管家提案（steward-config-patch.ts）用同一份。 */
export const CONFIG_PATCH_KEYS = new Set(['project', 'members', 'repos', 'roles', 'models', 'providers', 'budget', 'lead', 'route', 'scheduling', 'retry', 'lessons', 'steward', 'knowledgeDefaults', 'contextBudgetTokens', 'contextInline', 'sandbox'])
const tokenCount = (value: unknown, name: string, min: number): void => {
  if (!Number.isSafeInteger(value) || (value as number) < min) throw new HttpError(400, `${name} 必须是${min > 0 ? '正' : '非负'}整数`)
}
/** 和仓库一样只查补丁碰到的项，旧配置不因规则变严挡住其他修改。contextInline 可以填 0：不自动附全文，只给清单。 */
export function patchedSettings(patch: Record<string, unknown>, next: Partial<Config>): void {
  if (Object.hasOwn(patch, 'scheduling') || Object.hasOwn(patch, 'retry')) validateScheduling(next)
  if (Object.hasOwn(patch, 'contextBudgetTokens') && next.contextBudgetTokens !== undefined) tokenCount(next.contextBudgetTokens, 'contextBudgetTokens', 1)
  if (!Object.hasOwn(patch, 'contextInline') || next.contextInline === undefined) return
  const inline: unknown = next.contextInline
  if (!inline || typeof inline !== 'object' || Array.isArray(inline)) throw new HttpError(400, 'contextInline 必须是对象')
  for (const [key, value] of Object.entries(inline)) {
    if (key !== 'maxTokens' && key !== 'maxFileTokens') throw new HttpError(400, 'contextInline 只能设置 maxTokens、maxFileTokens')
    tokenCount(value, `contextInline.${key}`, 0)
  }
}
export async function patchConfig(stores: ProjectStores, patch: Record<string, unknown>, author: Actor, reason: string): Promise<Config> {
  if (Object.keys(patch).some((key) => !CONFIG_PATCH_KEYS.has(key))) throw new HttpError(400, '配置包含不允许修改的键')
  if (patch.project !== undefined && (!patch.project || typeof patch.project !== 'object' || Array.isArray(patch.project) || Object.keys(patch.project).some((key) => !['name', 'description', 'color'].includes(key)))) throw new HttpError(400, 'project 只能修改 name、description、color')
  const merge = (current: unknown, value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return structuredClone(value)
    const result: Record<string, unknown> = current && typeof current === 'object' && !Array.isArray(current) ? structuredClone(current) as Record<string, unknown> : {}
    for (const [key, entry] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new HttpError(400, '配置键不合法')
      if (entry === null) delete result[key]
      else result[key] = merge(result[key], entry)
    }
    return result
  }
  // 配置修改登记为受控写入：否则节点执行期间改配置，会被写权限守卫算到正在执行的 agent 头上。
  await systemWrite(stores.projectDir, CONFIG_WRITE_PATHS, () => changeConfig(stores, author, reason, 'config.patch', (config) => {
    const next = merge(config, patch) as Config
    text(next.project?.name, 'project.name')
    for (const key of ['description', 'color'] as const) if (next.project[key] !== undefined) text(next.project[key], `project.${key}`, true)
    if (next.members !== undefined) next.members = members(next.members)
    patchedSettings(patch, next)
    if (next.repos !== undefined) {
      if (!Array.isArray(next.repos)) throw new HttpError(400, 'repos 必须是数组')
      next.repos = next.repos.map((value) => repoBinding(value as unknown as Record<string, unknown>))
      // 只查新增或改了地址的，已有的旧绑定不因为规则变严就挡住其他配置修改
      for (const repo of next.repos) if (repo.url !== undefined && repo.url !== config.repos?.find((item) => item.id === repo.id)?.url) remoteUrl(repo.url)
      if (new Set(next.repos.map((repo) => repo.id)).size !== next.repos.length) throw new HttpError(400, '仓库 ID 重复')
    }
    for (const key of Object.keys(config)) delete (config as unknown as Record<string, unknown>)[key]
    Object.assign(config, next)
  }))
  return stores.config
}
