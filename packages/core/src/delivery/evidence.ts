import type { ReleaseBasis } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import type { ArtifactRecord, ArtifactRef, ArtifactVersion, EventPayloads, EvidenceOrigin, NodeKind, RunId, RunState, TestedCode, WorkflowSnapshot } from '../types.js'
import { isObject } from '../insights/artifacts.js'
import { buildRunGraph } from '../insights/graph.js'
import { loadRunGraph } from '../store/run-graph.js'
import { listPaths, productChunks, SUMMARY_PATH, treeDrift } from './code-state.js'
import { runGateEdits } from './gate-edits.js'

type Kinds = Map<string, NodeKind | undefined>
/** 已经读在手里的运行：需求列表会反复算准出依据，不重读同一份状态。 */
export interface KnownRun { run: RunState; snapshot: WorkflowSnapshot }

const COMMIT = /^[a-f0-9]{7,40}$/i
const CLAIM_KEYS = ['testedCommit', 'tested_commit', 'gitHead', 'git_head']
type Claims = Pick<EvidenceOrigin, 'tested' | 'claimedCommit'>
/** 内容按 sha256 不变，解析一次就够。 */
const claims = new Map<string, Claims>()

function parseClaims(content: string): Claims {
  let data: unknown
  try { data = JSON.parse(content) } catch { return {} }
  if (!isObject(data)) return {}
  const tested = isObject(data.tested) && [data.tested.head, data.tested.tree].every((id) => typeof id === 'string' && COMMIT.test(id)) && typeof data.tested.dir === 'string'
    ? data.tested as unknown as TestedCode : undefined
  const claimedCommit = CLAIM_KEYS.map((key) => data[key]).find((value): value is string => typeof value === 'string' && COMMIT.test(value))
  return { ...(tested ? { tested } : {}), ...(claimedCommit ? { claimedCommit } : {}) }
}

async function claimsOf(stores: ProjectStores, requirementId: string, path: string, version: ArtifactVersion): Promise<Claims> {
  if (!path.endsWith('.json') || !version.sha256) return {}
  const cached = claims.get(version.sha256)
  if (cached) return cached
  const content = await stores.workspaces.readArtifact({ workspace: requirementId, path, version: version.version }).catch(() => undefined)
  const parsed = content ? parseClaims(content.toString('utf8')) : {}
  if (claims.size > 500) claims.clear()
  claims.set(version.sha256, parsed)
  return parsed
}

/** 产物版本由谁产出：只看平台写的产出节点和作者；`tested` 只认平台写的，别人写的同名字段最多算自述。 */
export function originReader(stores: ProjectStores, requirementId: string, known?: KnownRun): (record: ArtifactRecord, version: ArtifactVersion) => Promise<EvidenceOrigin> {
  const graphs = new Map<RunId, Promise<Kinds>>()
  if (known) graphs.set(known.run.runId, Promise.resolve(new Map(buildRunGraph(known.snapshot, known.run).nodes.map((node) => [node.id, node.kind]))))
  const kindOf = async (runId: RunId, nodeId: string): Promise<NodeKind | undefined> => {
    let graph = graphs.get(runId)
    if (!graph) {
      // 运行目录可能已经清理：认不出产出节点就按来源不明处理
      graph = loadRunGraph(stores, runId).then((nodes): Kinds => new Map(nodes.map((node) => [node.id, node.kind])), (): Kinds => new Map())
      graphs.set(runId, graph)
    }
    return (await graph).get(nodeId)
  }
  return async (record, version) => {
    const { author, producedBy } = version
    const kind = author.type === 'system' && producedBy ? await kindOf(producedBy.runId, producedBy.nodeId) : undefined
    const by = author.type !== 'system' ? author.type : kind === 'script' || kind === 'gate' ? 'platform' : 'unknown'
    const { tested, claimedCommit } = await claimsOf(stores, requirementId, record.path, version)
    const claimed = claimedCommit ?? tested?.head
    return { path: record.path, version: version.version, by, at: version.createdAt,
      ...(author.type === 'agent' ? { who: author.role } : author.type === 'human' ? { who: author.id } : {}),
      ...(producedBy ? { runId: producedBy.runId, nodeId: producedBy.nodeId } : {}),
      ...(by === 'platform' ? tested && { tested } : claimed && { claimedCommit: claimed }) }
  }
}

/** 结果产出之后，存放区里又登记了改动产品代码的 diff：修完代码没重跑用例就是这种情况。 */
async function laterChanges(stores: ProjectStores, requirementId: string, artifacts: ArtifactRecord[], since: string): Promise<string | undefined> {
  const read = async (record: ArtifactRecord, version: ArtifactVersion | undefined) => productChunks(
    version?.sha256 ? (await stores.workspaces.readArtifact({ workspace: requirementId, path: record.path, version: version.version }))?.toString('utf8') ?? '' : '')
  const changed = new Set<string>()
  for (const record of artifacts) {
    const latest = record.versions.at(-1)!
    if (record.kind !== 'code-change' || latest.createdAt <= since) continue
    const [now, before] = await Promise.all([read(record, latest), read(record, record.versions.filter((version) => version.createdAt <= since).at(-1))])
    for (const path of new Set([...now.keys(), ...before.keys()])) if (now.get(path) !== before.get(path)) changed.add(path)
  }
  return changed.size ? `这份用例结果产出之后，又改了 ${listPaths([...changed])}` : undefined
}

/** 交付校验用的用例汇总：由谁产出、测的是不是现在的产品代码。没有汇总时返回 undefined。 */
export async function summaryOrigin(stores: ProjectStores, requirementId: string, artifacts: ArtifactRecord[], runId: RunId): Promise<EvidenceOrigin | undefined> {
  const record = artifacts.find((artifact) => artifact.path === SUMMARY_PATH)
  const version = record?.versions.at(-1)
  if (!record || !version?.sha256) return undefined
  const origin = await originReader(stores, requirementId)(record, version)
  if (origin.by === 'unknown') {
    // agent 写了没声明的文件时，平台只在事件里记了一笔；拿路径和哈希对得上，就知道是谁写的
    const written = (await stores.events.read(runId, { types: ['artifact.untracked'] })).find((event) => {
      const data = event.data as EventPayloads['artifact.untracked']
      return data.path === SUMMARY_PATH && data.sha256 === version.sha256
    })
    if (written?.actor.type === 'agent') Object.assign(origin, { by: 'agent', who: written.actor.role, runId, nodeId: written.nodeId })
  }
  const stale = (origin.tested && await treeDrift(stores, origin.tested)) ?? await laterChanges(stores, requirementId, artifacts, version.createdAt)
  return { ...origin, ...(stale ? { stale } : {}) }
}

/** 准出结论引用的执行结果。能解析的 JSON 汇总优先：日志、截图只是它的附件，逐个列出来反而看不清。 */
function referencedResults(artifacts: ArtifactRecord[], refs: ArtifactRef[]): Array<[ArtifactRecord, ArtifactVersion]> {
  const found = refs.flatMap((ref): Array<[ArtifactRecord, ArtifactVersion]> => {
    const record = artifacts.find((artifact) => artifact.path === ref.path)
    const version = record?.versions.find((item) => item.version === ref.version) ?? record?.versions.at(-1)
    return record && version?.sha256 && record.kind === 'evidence' ? [[record, version]] : []
  })
  const summaries = found.filter(([record]) => record.path.endsWith('.json') && !/^evidence\/[^/]+\//.test(record.path))
  return summaries.length ? summaries : found
}

/**
 * 准出结论的依据（docs/design/50 §3）。判定文件（decision）看它那个版本引用了哪些执行结果；
 * 人工签字没有引用，看这次运行里最新的用例汇总。需求列表也会算，所以只读存储、不调 git。
 */
export async function releaseBasis(stores: ProjectStores, requirementId: string, artifacts: ArtifactRecord[], known: KnownRun, decision?: ArtifactVersion): Promise<ReleaseBasis> {
  const summary = artifacts.find((artifact) => artifact.path === SUMMARY_PATH)?.versions.at(-1)
  const refs = decision ? decision.derivedFrom
    : summary && summary.createdAt >= known.run.startedAt ? [{ workspace: requirementId, path: SUMMARY_PATH, version: summary.version }] : []
  const originOf = originReader(stores, requirementId, known)
  const evidence = await Promise.all(referencedResults(artifacts, refs).map(([record, version]) => originOf(record, version)))
  const author = decision?.author
  const level = !evidence.length ? 'none'
    : author?.type === 'agent' && evidence.some((item) => item.by === 'agent' && item.who === author.role) ? 'self'
      : evidence.every((item) => item.by === 'platform' || item.by === 'human') ? 'platform' : 'other'
  const stale = evidence.length ? await laterChanges(stores, requirementId, artifacts, evidence.map((item) => item.at).sort().at(-1)!) : undefined
  const gateEdits = await runGateEdits(stores, known.run.runId)
  return { level, evidence: evidence.slice(0, 20), ...(stale ? { stale } : {}), ...(gateEdits ? { gateEdits } : {}) }
}
