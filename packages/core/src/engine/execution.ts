import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { AgentNodeDef, EventPayloads, NodeContext, NodeState, SandboxProvider, SandboxMount, MeshonalConfig, SnapshotManifest, Actor } from '../types.js'
import { BlockedError, WorktreeRecoveryError, type HarnessHost } from './harness.js'
import { locateNodeWorktree, nodeWorktreePath, safeNodeName } from './node-worktree.js'
import { systemWrite, WriteGuard } from './guard.js'
import { sha256 } from '../util/hash.js'
import { assertNoSymlinks, readJsonFile, writeFileAtomic } from '../store/fs-utils.js'
import { runDir } from '../store/paths.js'
import { gateEditKey, scanGateEdits, summarizeGateEdits, type GateEditFinding } from './gate-edit.js'

// 执行面由独立包提供；延迟加载避免 core 初始化时反向加载依赖 core 的适配器。
interface ExecutionAdapters {
  createRepoManager(options: { projectDir: string; meshonalDir: string; repos: NonNullable<MeshonalConfig['repos']> }): import('../interfaces.js').RepoManager
  selectSandboxProvider(config: MeshonalConfig['sandbox']): Promise<SandboxProvider>
  syncSkills(options: { skillsDir: string; targetRoot: string; harness: string }): Promise<unknown>
}
let adapters: Promise<ExecutionAdapters> | undefined
export function executionAdapters(): Promise<ExecutionAdapters> {
  const name = '@meshonal/sandbox'
  return adapters ??= import(name) as Promise<ExecutionAdapters>
}
export { safeNodeName } from './node-worktree.js'
export const diffPath = (id: string): string => `tasks/${safeNodeName(id)}.diff`

/** 确保已有工作树节点落在当前受管目录下；空间迁移后自动从历史分支重建并回写节点状态。 */
export async function ensureNodeWorktree(
  host: HarnessHost,
  nodeId: string,
  repoId: string,
  previous: NonNullable<NodeState['worktree']>,
  ns?: NodeState,
): Promise<NonNullable<NodeState['worktree']>> {
  const { stores, repos } = host.deps
  if (!repos) throw new Error(`节点 ${nodeId} 使用仓库 ${repoId}，但未接入 RepoManager`)
  const actual = host.state.nodes[nodeId]!
  const target = ns ?? actual
  try {
    if (previous.repo !== repoId) throw new Error(`记录的仓库 ${previous.repo} 与当前节点不符`)
    const located = await locateNodeWorktree(stores, repos, host.state.runId, nodeId, previous)
    if (located.tree) {
      const changed = located.tree.path !== previous.path || located.tree.branch !== previous.branch
      const restored = !actual.worktree
      target.worktree = actual.worktree = located.tree
      if (changed) {
        delete target.sessionRef; delete actual.sessionRef
        await host.emit('worktree.created', located.tree, nodeId)
      } else if (restored) await host.save()
      return located.tree
    }
    const tree = await systemWrite(stores.projectDir, ['.meshonal/worktrees/**'], () =>
      repos.createWorktree({ repoId, runId: host.state.runId, nodeId, base: located.ref }))
    if (tree.bootstrap) {
      await host.emit('worktree.bootstrapped', { ...tree.bootstrap, repo: repoId, path: tree.path }, nodeId)
      if (!tree.bootstrap.ok) throw new Error(tree.bootstrap.output ?? repoId)
    }
    // 重建从任务分支 HEAD 开始，但累计 diff 仍然要对比第一轮的基准。
    target.worktree = actual.worktree = { ...tree, repo: repoId, base: previous.base }
    delete target.sessionRef; delete actual.sessionRef
    await host.emit('log', { level: 'warn', message: `已从 ${previous.branch} 的已提交进度重建工作树：${previous.path} → ${tree.path}。未从旧目录复制未提交文件。` }, nodeId)
    await host.emit('worktree.created', target.worktree, nodeId)
    return target.worktree
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new WorktreeRecoveryError(`不能恢复节点 ${nodeId} 的工作树（记录：${previous.path}；当前：${nodeWorktreePath(stores.meshonalDir, host.state.runId, nodeId)}）：${reason}`)
  }
}

export async function workingDirectory(host: HarnessHost, node: AgentNodeDef, ctx: NodeContext, ns: NodeState): Promise<string> {
  if (!node.repo) return ctx.projectDir
  const repos = host.deps.repos
  if (!repos) throw new Error(`节点 ${node.id} 使用仓库 ${node.repo}，但未接入 RepoManager`)
  const { stores } = host.deps
  const actual = host.state.nodes[node.id]!
  const previous = ns.worktree ?? actual.worktree ?? (await stores.events.read(ctx.runId, { nodeId: node.id, types: ['worktree.created'] }))
    .map(event => event.data as EventPayloads['worktree.created']).filter(tree => tree.repo === node.repo).at(-1)
  if (previous) return (await ensureNodeWorktree(host, node.id, node.repo, previous, ns)).path
  try {
    const tree = await systemWrite(stores.projectDir, ['.meshonal/worktrees/**'], async () => repos.createWorktree({ repoId: node.repo!, runId: ctx.runId, nodeId: node.id, ...await stackOn(host, node, ctx) }))
    if (tree.bootstrap) {
      await host.emit('worktree.bootstrapped', { ...tree.bootstrap, repo: node.repo, path: tree.path }, node.id)
      if (!tree.bootstrap.ok) throw new Error(tree.bootstrap.output ?? node.repo)
    }
    ns.worktree = actual.worktree = { ...tree, repo: node.repo, base: tree.base }
    await host.emit('worktree.created', ns.worktree, node.id)
    return ns.worktree.path
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new BlockedError(`worktree 引导失败：${reason}`)
  }
}

// 有依赖的任务叠在上游任务的改动上：先把上游 worktree 的改动提交到它的分支，新 worktree 从那里开，多个上游再依次合并。
// 否则每个任务都从默认分支开，后一个任务看不到前一个任务的代码，集成时各分支各自新增同一批文件而冲突。
async function stackOn(host: HarnessHost, node: AgentNodeDef, ctx: NodeContext): Promise<{ base?: string; merge?: string[] }> {
  const { stores, repos } = host.deps
  const explicit = typeof node.base === 'function' ? node.base(ctx) : node.base
  if (!repos?.commit || !host.graph) return explicit ? { base: explicit } : {}
  const nodeId = node.id, repo = node.repo!
  const childrenOf = (parentId: string): string[] => {
    if (!host.graph!.entries) return []
    const ids: string[] = []
    for (const [id, entry] of host.graph!.entries()) if (entry.parent === parentId) ids.push(id)
    return ids
  }
  const upstream = (id: string) => {
    const seen = new Set<string>()
    const visit = (current: string, includeChildren: boolean) => {
      const entry = host.graph!.get(current)
      if (!entry) return
      for (const need of entry.def.needs ?? []) if (!seen.has(need)) { seen.add(need); visit(need, true) }
      // 子节点晚于父容器的前置依赖，使循环体/展开项里的 worktree 覆盖容器外更早的同仓库节点。
      if (!includeChildren) {
        let parent = entry.parent
        while (parent) {
          for (const need of host.graph!.get(parent)?.def.needs ?? []) if (!seen.has(need)) { seen.add(need); visit(need, true) }
          parent = host.graph!.get(parent)?.parent
        }
      }
      if (includeChildren) {
        for (const childId of childrenOf(current)) if (!seen.has(childId)) { seen.add(childId); visit(childId, true) }
      }
    }
    visit(id, false)
    return seen
  }
  const trees = [...upstream(nodeId)].filter((id) => host.state.nodes[id]?.worktree?.repo === repo)
  // 只叠最近的上游：更早的上游已经在它们的分支里（评审节点和被评审节点共用同一个 worktree）
  const nearest = new Map<string, string>()
  for (const id of trees) if (!trees.some((other) => other !== id && upstream(other).has(id))) nearest.set(host.state.nodes[id]!.worktree!.path, id)
  const heads: string[] = []
  for (const [, id] of nearest) {
    const upstreamTree = host.state.nodes[id]!.worktree!
    // 空间迁移后记录的绝对路径可能指向旧目录；按当前受管目录定位，目录不在时直接用仓库里已提交的上游分支。
    const located = await locateNodeWorktree(stores, repos, ctx.runId, id, upstreamTree)
    heads.push(located.tree ? await repos.commit(located.tree.path, `任务 ${id}`) : located.ref)
  }
  const [base, ...merge] = explicit ? [explicit, ...heads] : heads
  return base ? { base, ...(merge.length ? { merge } : {}) } : {}
}

/** 存下节点 worktree 的累计改动，返回存下的 patch；没有 worktree 时返回 undefined。 */
export async function saveWorktreeDiff(host: HarnessHost, nodeId: string, ns: NodeState, base?: string, actor?: Actor): Promise<string | undefined> {
  if (!ns.worktree) return undefined
  const { stores, repos } = host.deps
  const diff = await repos!.diff(ns.worktree.path, base ?? ns.worktree.base)
  const patch = diff.patch.split(/(?=^diff --git )/m).filter((chunk) => !/^diff --git "?a\/\.(agents|claude)\/skills\//.test(chunk)).join('')
  const path = diffPath(nodeId)
  const prefix = relative(stores.projectDir, stores.workspaces.dir(host.state.requirementId))
  await host.guard.system([`${prefix}/${path}`], async () => {
    const ref = await stores.workspaces.writeArtifact({ ref: { workspace: host.state.requirementId, path }, content: patch,
      kind: 'code-change', author: actor ?? { type: 'system', id: 'engine' }, reason: `仓库 ${ns.worktree!.repo} 节点 ${nodeId} 的改动`,
      producedBy: { runId: host.state.runId, nodeId, invocationId: actor?.type === 'agent' ? actor.invocationId : undefined }, derivedFrom: ns.inputs })
    const actual = host.state.nodes[nodeId]!
    actual.outputs = [...actual.outputs.filter((output) => output.path !== path), ref]
    ns.outputs = actual.outputs
    await host.emit('artifact.written', { ref, kind: 'code-change', sha256: sha256(patch) }, nodeId, actor)
  })
  return patch
}

/**
 * 作弊式改动扫描（36 §3.4-1）：明细写进运行目录，时间线只记一条 warn 日志，这里不拦截、不算守卫违规；
 * 拦不拦在交付校验里判（docs/design/50 §4）。diff 是累计的，同一节点多次调用只报新出现的发现。
 */
export async function recordGateEdits(host: HarnessHost, nodeId: string, patch: string, actor?: Actor): Promise<void> {
  const { meshonalDir, config } = host.deps.stores
  const mode = config.guard?.gateEdit?.mode ?? 'observe'
  if (mode === 'off') return
  const file = join(runDir(meshonalDir, host.state.runId), 'gate-edit', `${nodeId}.json`)
  await assertNoSymlinks(meshonalDir, file)
  const findings = scanGateEdits(patch)
  const previous = new Set((await readJsonFile<{ findings: GateEditFinding[] }>(file))?.findings.map(gateEditKey))
  const current = new Set(findings.map(gateEditKey))
  if (current.size === previous.size && [...current].every((key) => previous.has(key))) return
  await mkdir(dirname(file), { recursive: true })
  await writeFileAtomic(file, JSON.stringify({ nodeId, mode, at: host.timestamp(), findings }, null, 2))
  const fresh = findings.filter((finding) => !previous.has(gateEditKey(finding)))
  if (fresh.length) await host.emit('log', { level: 'warn', message: `改动扫描（${mode === 'enforce' ? '强规则命中会拦下交付校验' : '观察，不拦截'}）：${summarizeGateEdits(fresh)}` }, nodeId, actor)
}

export async function sandboxCall(host: HarnessHost, cwd: string, harness: string, ctx: NodeContext, env: Record<string, string>, timeoutMs?: number, directories: string[] = [], snapshot?: SnapshotManifest) {
  const { stores } = host.deps
  const adapters = await executionAdapters()
  if (host.deps.skillsDir) await systemWrite(stores.projectDir, ['.agents/skills/**', '.claude/skills/**', '.meshonal/worktrees/**'],
    () => adapters.syncSkills({ skillsDir: host.deps.skillsDir!, targetRoot: cwd, harness }))
  const provider = host.deps.sandbox ?? await adapters.selectSandboxProvider(stores.config.sandbox)
  const mounts: SandboxMount[] = [{ source: cwd, target: cwd, mode: 'rw' as const }, { source: ctx.workspaceDir, target: ctx.workspaceDir, mode: 'rw' as const }]
  for (const path of directories) if (path !== cwd) mounts.push({ source: path, target: path, mode: 'rw' })
  if (env.MESHONAL_TRANSCRIPT) mounts.push({ source: dirname(env.MESHONAL_TRANSCRIPT), target: dirname(env.MESHONAL_TRANSCRIPT), mode: 'rw' })
  for (const source of [host.deps.skillsDir ?? stores.paths.skills, stores.paths.knowledge]) {
    try { await access(source) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    mounts.push({ source, target: source, mode: 'ro' })
  }
  if (env.MESHONAL_FROZEN_INPUT_DIR && !snapshot) {
    const source = env.MESHONAL_FROZEN_INPUT_DIR
    mounts.push({ source, target: source, mode: 'ro' })
  }
  if (snapshot) {
    const source = join(stores.meshonalDir, snapshot.dir)
    mounts.push({ source, target: source, mode: 'ro' })
  }
  const sandbox = await provider.create({ workdir: cwd, mounts, env, network: stores.config.sandbox?.network, image: stores.config.sandbox?.image,
    limits: timeoutMs ? { timeoutMs } : undefined })
  if (snapshot && ['bwrap', 'docker'].includes(sandbox.provider)) {
    snapshot.readOnly = 'sandbox'
    await host.guard.system([`.meshonal/${snapshot.dir}/**`], () => writeFile(join(stores.meshonalDir, snapshot.dir, 'manifest.json'), JSON.stringify(snapshot, null, 2)))
    await host.emit('snapshot.created', snapshot, ctx.nodeId)
  }
  return sandbox
}

export function cwdGuard(host: HarnessHost, cwd: string): WriteGuard {
  return cwd === host.deps.stores.projectDir ? host.guard : new WriteGuard(cwd)
}


// 只读取已冻结的最终产物版本，避免把评审中间稿算作实际引用。
export async function recordKnowledgeUsage(host: HarnessHost, nodeId: string, outputs: import('../types.js').ArtifactRef[]): Promise<void> {
  const { readKnowledgeQueries, appendKnowledgeQuery } = await import('../knowledge/support.js')
  const stores = host.deps.stores
  const queries = (await readKnowledgeQueries(stores)).filter(q => q.type !== 'used' && q.runId === host.state.runId && q.nodeId === nodeId)
  for (const artifact of outputs) {
    const content = (await stores.workspaces.readArtifact(artifact))?.toString('utf8')
    if (!content) continue
    for (const query of queries) {
      const refs = [...new Set(query.top.filter(h => content.includes(h.ref)).map(h => h.ref))]
      if (!refs.length) continue
      await host.emit('knowledge.used', { queryId: query.queryId, refs, artifact }, nodeId)
      await appendKnowledgeQuery(stores, { queryId: query.queryId, type: 'used', at: new Date().toISOString(), refs, top: [], bases: [], text: '', tokens: 0, latencyMs: 0 })
    }
  }
}
