import type { ArtifactRef, TraceGraph, TraceNodeType } from '@meshonal/core'

export type TraceRel = TraceGraph['edges'][number]['rel']
export type TraceViewMode = 'lineage' | 'verify' | 'list'

export interface CompactMember {
  id: string
  path?: string
  label: string
  type: TraceNodeType
  version?: number
  versions: number[]
  status?: string
  runIds?: string[]
  nodeId?: string
}

export interface CompactTraceNode {
  id: string
  type: TraceNodeType
  label: string
  sublabel?: string
  full: string
  status?: string
  ref?: ArtifactRef
  versions?: number[]
  runs?: Array<{ runId: string; nodeId: string }>
  isGroup: boolean
  groupDir?: string
  memberCount: number
  members: CompactMember[]
  isInput?: boolean
}

export interface CompactTraceEdge {
  id: string
  from: string
  to: string
  rel: TraceRel
  weight: number
}

export interface NeighborLink {
  id: string
  rel: TraceRel
  weight: number
}

export interface CompactTraceResult {
  nodes: CompactTraceNode[]
  edges: CompactTraceEdge[]
  stats: {
    rawNodes: number
    rawEdges: number
    compactNodes: number
    compactEdges: number
    foldedVersions: number
    bundledFiles: number
    reducedEdges: number
    inputBundles: number
    verifyNodes: number
  }
  directLinks: {
    upstream: Map<string, NeighborLink[]>
    downstream: Map<string, NeighborLink[]>
  }
}

export interface CompactOptions {
  mode?: TraceViewMode
  hideInputs?: boolean
  /** 同一目录下超过该数量的同类型产物自动折叠成目录包（默认 3）。 */
  bundleThreshold?: number
}

const ALWAYS_BUNDLE_PREFIXES = [
  'inputs/source-materials',
  'inputs/skill',
  'reviews/',
  'research/',
  'scripts/',
]

const MILESTONE_RE = /^(?:reports|spec|test-plan|decisions)\/[^/]+\.(?:md|html)$/i
const VERIFY_TYPES = new Set<TraceNodeType>(['requirement', 'ac', 'case', 'task', 'code', 'evidence', 'verdict'])
const TYPE_ORDER: Record<TraceNodeType, number> = {
  requirement: 0,
  'run-node': 1,
  artifact: 2,
  ac: 3,
  case: 4,
  task: 4,
  code: 5,
  evidence: 5,
  verdict: 6,
}

const TYPE_PRIORITY: Record<TraceNodeType, number> = {
  requirement: 8,
  ac: 7,
  verdict: 6,
  case: 5,
  task: 4,
  code: 3,
  evidence: 2,
  'run-node': 1,
  artifact: 0,
}

function cleanAcLabel(id: string, rawLabel: string): string {
  const cleaned = rawLabel.replace(/^["',，。；;:\s]+|["',，。；;:\s]+$/g, '').trim()
  if (!cleaned || cleaned === id || !/[\p{L}\p{N}]/u.test(cleaned)) return id
  const short = cleaned.length > 32 ? `${cleaned.slice(0, 30)}…` : cleaned
  return short.startsWith(id) ? short : `${id} · ${short}`
}

function parseRunNode(n: TraceGraph['nodes'][number]): { runId: string; nodeId: string } | null {
  if (n.type !== 'run-node') return null
  const idx = n.label.indexOf(' / ')
  if (idx > 0) return { runId: n.label.slice(0, idx), nodeId: n.label.slice(idx + 3) }
  const parts = n.id.split(':')
  if (parts.length >= 3) return { runId: decodeURIComponent(parts[1]!), nodeId: decodeURIComponent(parts.slice(2).join(':')) }
  return { runId: '', nodeId: n.label }
}

function stripVersionSuffix(label: string): string {
  return label.replace(/\s*·\s*v\d+$|（版本未解析）$/, '')
}

function folderBucket(path: string): string {
  const clean = path.replace(/^\/+/, '')
  const segs = clean.split('/').filter(Boolean)
  if (segs.length <= 1) return '(root)'
  if (segs.length === 2) return segs[0]!
  return `${segs[0]}/${segs[1]}`
}

function isAlwaysBundled(bucket: string, path: string): boolean {
  if (ALWAYS_BUNDLE_PREFIXES.some((p) => bucket === p || `${bucket}/`.startsWith(p) || path.startsWith(p))) return true
  if (path.startsWith('evidence/') && path.split('/').length >= 3) return true
  return false
}

function isInputPath(path?: string): boolean {
  return Boolean(path && (path === 'inputs' || path.startsWith('inputs/')))
}

function memberPriority(m: CompactMember): number {
  const p = m.path ?? m.label
  if (/summary\.md$|plan\.md$|selftest\.md$|prd\.md$|verdict\.json$|SKILL\.md$/i.test(p)) return 0
  if (/\.md$/i.test(p)) return 1
  if (/\.html$/i.test(p)) return 2
  if (/\.json$/i.test(p)) return 3
  return 4
}

function shortPathLabel(path: string, version?: number): string {
  const segs = path.split('/').filter(Boolean)
  const base = segs.length <= 2 ? path : `…/${segs.slice(-2).join('/')}`
  return version !== undefined ? `${base} · v${version}` : base
}

/**
 * 将高密度原始追溯图聚合为主链路可读图：
 * 1. 同一产物的历史版本合并为单个逻辑节点；
 * 2. 同一逻辑步骤的多轮运行节点按 nodeId 折叠；
 * 3. 批量目录（inputs/source-materials、evidence/*、reviews/*、research/* 等）按二级目录聚合为分组节点；
 * 4. 将通过同一 run-node 的 N×M `derives` 网格重路由为 `输入 → run-node → 产出` 沙漏流；
 * 5. 对 `derives` 边做传递约简（保留所有语义边 covers/implements/verifies/judged/produced 与完整可达性）。
 */
export function compactTraceGraph(g: TraceGraph, options: CompactOptions = {}): CompactTraceResult {
  const mode = options.mode ?? 'lineage'
  const hideInputs = options.hideInputs ?? false
  const bundleThreshold = options.bundleThreshold ?? 3

  const rawNodes = g.nodes.length
  const rawEdges = g.edges.length

  // Step 1: 版本折叠 + 运行节点按逻辑 nodeId 折叠
  interface FoldedNode {
    id: string
    type: TraceNodeType
    path?: string
    label: string
    full: string
    status?: string
    ref?: ArtifactRef
    versions: number[]
    runs: Array<{ runId: string; nodeId: string }>
    isInput: boolean
  }

  const foldedMap = new Map<string, FoldedNode>()
  const rawToFolded = new Map<string, string>()
  let foldedVersions = 0

  for (const n of g.nodes) {
    if (n.ref?.path) {
      const key = `art:${n.ref.workspace}:${n.ref.path}`
      const existing = foldedMap.get(key)
      const v = n.ref.version
      if (existing) {
        foldedVersions++
        if (v !== undefined && !existing.versions.includes(v)) existing.versions.push(v)
        const maxV = Math.max(...existing.versions, 0)
        if (v !== undefined && v >= maxV) {
          existing.ref = n.ref
          existing.status = n.status ?? existing.status
        }
        if (existing.type === 'artifact' && n.type !== 'artifact') existing.type = n.type
      } else {
        foldedMap.set(key, {
          id: key,
          type: n.type,
          path: n.ref.path,
          label: stripVersionSuffix(n.label),
          full: n.ref.path,
          status: n.status,
          ref: n.ref,
          versions: v !== undefined ? [v] : [],
          runs: [],
          isInput: isInputPath(n.ref.path),
        })
      }
      rawToFolded.set(n.id, key)
      continue
    }

    if (n.type === 'run-node') {
      const parsed = parseRunNode(n)
      const nodeId = parsed?.nodeId ?? n.label
      const key = `step:${nodeId}`
      const existing = foldedMap.get(key)
      if (existing) {
        if (parsed?.runId && !existing.runs.some((r) => r.runId === parsed.runId && r.nodeId === parsed.nodeId)) {
          existing.runs.push(parsed)
        }
      } else {
        foldedMap.set(key, {
          id: key,
          type: 'run-node',
          label: nodeId,
          full: parsed?.runId ? `${nodeId} (${parsed.runId})` : nodeId,
          status: n.status,
          versions: [],
          runs: parsed ? [parsed] : [],
          isInput: false,
        })
      }
      rawToFolded.set(n.id, key)
      continue
    }

    foldedMap.set(n.id, {
      id: n.id,
      type: n.type,
      label: n.label,
      full: n.label,
      status: n.status,
      ref: n.ref,
      versions: [],
      runs: [],
      isInput: false,
    })
    rawToFolded.set(n.id, n.id)
  }

  for (const f of foldedMap.values()) {
    f.versions.sort((a, b) => a - b)
    f.runs.sort((a, b) => b.runId.localeCompare(a.runId))
  }

  // Step 2: 按二级目录桶聚合可折叠的产物（同目录合并为单一目录包；判决文件单独保留，仅当同目录有多个非判决文件时按多数类型定性）
  const bucketCandidates = new Map<string, FoldedNode[]>()
  const verdictCounts = new Map<string, number>()
  for (const f of foldedMap.values()) {
    if (f.path && f.type === 'verdict') {
      const b = folderBucket(f.path)
      verdictCounts.set(b, (verdictCounts.get(b) ?? 0) + 1)
    }
  }
  for (const f of foldedMap.values()) {
    if (!f.path) continue
    if (f.type === 'requirement' || f.type === 'ac' || f.type === 'case' || f.type === 'run-node') continue
    if (f.type === 'verdict' && (verdictCounts.get(folderBucket(f.path)) ?? 0) < 4) continue
    if (f.type === 'task' && !f.path.includes('/classic/')) continue
    const bucket = folderBucket(f.path)
    if (bucket === '(root)') continue
    const list = bucketCandidates.get(bucket) ?? []
    list.push(f)
    bucketCandidates.set(bucket, list)
  }

  const compactNodesMap = new Map<string, CompactTraceNode>()
  const foldedToCompact = new Map<string, string>()
  let bundledFiles = 0

  // 先识别需要折叠的桶
  const bundledIds = new Set<string>()
  for (const [bucket, list] of bucketCandidates) {
    const force = list.some((item) => item.path && isAlwaysBundled(bucket, item.path))
    const milestoneItems = list.filter((item) => item.path && MILESTONE_RE.test(item.path))
    const nonMilestone = list.filter((item) => !item.path || !MILESTONE_RE.test(item.path))

    // 如果是 reports/test-plan 这类里程碑目录且核心文档 <= 4 份，保留核心 .md/.html 单独显示，仅折叠其余批量文件
    const toBundle = !force && milestoneItems.length > 0 && milestoneItems.length <= 4
      ? (nonMilestone.length >= bundleThreshold ? nonMilestone : [])
      : (list.length >= (force ? 2 : bundleThreshold) ? list : [])

    if (toBundle.length < 2) continue

    // 按目录内占多数的文件类型作为分组标签（平手时按语义优先级）
    const typeFreq = new Map<TraceNodeType, number>()
    for (const item of toBundle) typeFreq.set(item.type, (typeFreq.get(item.type) ?? 0) + 1)
    const bucketType = [...typeFreq.entries()]
      .sort((a, b) => b[1] - a[1] || TYPE_PRIORITY[b[0]] - TYPE_PRIORITY[a[0]])[0]![0]
    const groupId = `group:${bucket}`
    const members: CompactMember[] = toBundle
      .map((item) => ({
        id: item.id,
        path: item.path,
        label: item.path ? item.path.slice(bucket.length + 1) || item.path : item.label,
        type: item.type,
        version: item.versions.at(-1),
        versions: item.versions,
        status: item.status,
      }))
      .sort((a, b) => memberPriority(a) - memberPriority(b) || a.label.localeCompare(b.label))

    bundledFiles += members.length
    for (const item of toBundle) {
      bundledIds.add(item.id)
      foldedToCompact.set(item.id, groupId)
    }

    const inputFlag = toBundle.every((item) => item.isInput)
    const typeUnit = bucketType === 'evidence' ? '项证据' : bucketType === 'code' ? '处代码' : bucketType === 'verdict' ? '份判决' : bucketType === 'task' ? '项任务' : inputFlag ? '项物料' : '个文件'
    compactNodesMap.set(groupId, {
      id: groupId,
      type: bucketType,
      label: bucket,
      sublabel: `${members.length} ${typeUnit}`,
      full: `${bucket}/ (${members.length} ${typeUnit})`,
      isGroup: true,
      groupDir: bucket,
      memberCount: members.length,
      members,
      isInput: inputFlag,
    })
  }

  // 其余未折叠节点直接映射为独立节点
  for (const f of foldedMap.values()) {
    if (bundledIds.has(f.id)) continue
    foldedToCompact.set(f.id, f.id)
    const latestV = f.versions.at(-1)
    let label = f.label
    let sublabel: string | undefined
    if (f.type === 'ac') {
      label = cleanAcLabel(f.id, f.label)
    } else if (f.path) {
      label = shortPathLabel(f.path, latestV)
      if (f.versions.length > 1) sublabel = `共 ${f.versions.length} 版`
    } else if (f.type === 'run-node') {
      if (f.runs.length > 1) sublabel = `${f.runs.length} 次运行`
    } else if (f.label.length > 36) {
      label = `${f.label.slice(0, 34)}…`
    }

    compactNodesMap.set(f.id, {
      id: f.id,
      type: f.type,
      label,
      sublabel,
      full: f.runs.length > 1 ? `${f.label}（${f.runs.length} 次运行，最新 ${f.runs[0]!.runId}）` : f.full,
      status: f.status,
      ref: f.ref,
      versions: f.versions.length ? f.versions : undefined,
      runs: f.runs.length ? f.runs : undefined,
      isGroup: false,
      memberCount: 1,
      members: [{
        id: f.id,
        path: f.path,
        label: f.path ?? f.label,
        type: f.type,
        version: latestV,
        versions: f.versions,
        status: f.status,
        runIds: f.runs.length ? f.runs.map((r) => r.runId) : undefined,
        nodeId: f.runs[0]?.nodeId,
      }],
      isInput: f.isInput,
    })
  }

  // Step 3: 聚合边（去重、去自环、记录原始权重）
  const aggEdges = new Map<string, CompactTraceEdge>()
  const addAggEdge = (from: string, to: string, rel: TraceRel, weight = 1) => {
    if (from === to || !compactNodesMap.has(from) || !compactNodesMap.has(to)) return
    const key = `${from}\0${to}\0${rel}`
    const existing = aggEdges.get(key)
    if (existing) existing.weight += weight
    else aggEdges.set(key, { id: `ce:${aggEdges.size}`, from, to, rel, weight })
  }

  for (const e of g.edges) {
    const f1 = rawToFolded.get(e.from)
    const f2 = rawToFolded.get(e.to)
    if (!f1 || !f2) continue
    const c1 = foldedToCompact.get(f1)
    const c2 = foldedToCompact.get(f2)
    if (!c1 || !c2 || c1 === c2) continue
    addAggEdge(c1, c2, e.rel, 1)
  }

  // 记录聚合后（未约简前）的直接上下游，供侧栏检查器使用
  const directUpstream = new Map<string, NeighborLink[]>()
  const directDownstream = new Map<string, NeighborLink[]>()
  const pushLink = (map: Map<string, NeighborLink[]>, key: string, link: NeighborLink) => {
    const list = map.get(key) ?? []
    list.push(link)
    map.set(key, list)
  }
  for (const e of aggEdges.values()) {
    pushLink(directDownstream, e.from, { id: e.to, rel: e.rel, weight: e.weight })
    pushLink(directUpstream, e.to, { id: e.from, rel: e.rel, weight: e.weight })
  }

  // 统计全图验证节点数（过滤前）
  const allCompactNodes = [...compactNodesMap.values()]
  const verifyNodeCount = allCompactNodes.filter((n) => n.type === 'ac' || n.type === 'case' || n.type === 'verdict' || n.type === 'task').length
  const inputBundleCount = allCompactNodes.filter((n) => n.isInput).length

  // Step 4: 按视图模式过滤可见节点
  let visibleIds = new Set(compactNodesMap.keys())
  if (mode === 'verify') {
    const keep = new Set<string>()
    for (const n of allCompactNodes) {
      if (VERIFY_TYPES.has(n.type)) keep.add(n.id)
    }
    for (const e of aggEdges.values()) {
      if (e.rel === 'covers' || e.rel === 'implements' || e.rel === 'verifies' || e.rel === 'judged') {
        keep.add(e.from)
        keep.add(e.to)
      }
    }
    visibleIds = keep
  } else if (hideInputs) {
    for (const n of allCompactNodes) {
      if (n.isInput) visibleIds.delete(n.id)
    }
  }

  let workingEdges = [...aggEdges.values()].filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to))

  // Step 5: 沙漏重路由——通过 run-node 合并 N×M 的 derives 网格为 `输入 → run-node → 产出`
  if (mode !== 'verify') {
    const producedBy = new Map<string, Set<string>>() // artifact -> set of run-nodes
    const producerOutputs = new Map<string, Set<string>>() // run-node -> set of artifacts
    for (const e of workingEdges) {
      if (e.rel !== 'produced') continue
      const fromNode = compactNodesMap.get(e.from)
      if (fromNode?.type !== 'run-node') continue
      if (!producedBy.has(e.to)) producedBy.set(e.to, new Set())
      producedBy.get(e.to)!.add(e.from)
      if (!producerOutputs.has(e.from)) producerOutputs.set(e.from, new Set())
      producerOutputs.get(e.from)!.add(e.to)
    }

    // 预计算每个 run-node 的直连输入集合（不含自身产出），仅在无环前提下改写
    const reroutedMap = new Map<string, CompactTraceEdge>()
    const upsertEdge = (from: string, to: string, rel: TraceRel, weight: number) => {
      if (from === to) return
      const key = `${from}\0${to}\0${rel}`
      const cur = reroutedMap.get(key)
      if (cur) cur.weight += weight
      else reroutedMap.set(key, { id: `re:${reroutedMap.size}`, from, to, rel, weight })
    }

    // 检查将 X -> P 写入是否与 P -> X 形成直接 2-环
    for (const e of workingEdges) {
      if (e.rel !== 'derives') {
        upsertEdge(e.from, e.to, e.rel, e.weight)
        continue
      }
      const producers = producedBy.get(e.to)
      if (!producers?.size) {
        upsertEdge(e.from, e.to, e.rel, e.weight)
        continue
      }
      // 选择一个合法且不产出 e.from 的 producer；如果有多个，优先非通用节点
      const eligible = [...producers].filter((p) => p !== e.from && !producerOutputs.get(p)?.has(e.from))
      if (!eligible.length) {
        upsertEdge(e.from, e.to, e.rel, e.weight)
        continue
      }
      for (const p of eligible) upsertEdge(e.from, p, 'derives', e.weight)
    }
    workingEdges = [...reroutedMap.values()]
  }

  // Step 6: 如果需求根节点没有出边，则自动挂接到入度为 0 的最早源节点（保证图从需求出发连贯）
  const reqNode = [...visibleIds].map((id) => compactNodesMap.get(id)!).find((n) => n.type === 'requirement')
  if (reqNode) {
    const reqHasOut = workingEdges.some((e) => e.from === reqNode.id)
    if (!reqHasOut) {
      const hasIn = new Set(workingEdges.map((e) => e.to))
      const roots = [...visibleIds]
        .filter((id) => id !== reqNode.id && !hasIn.has(id))
        .map((id) => compactNodesMap.get(id)!)
        .sort((a, b) => (a.isInput === b.isInput ? TYPE_ORDER[a.type] - TYPE_ORDER[b.type] : a.isInput ? -1 : 1))
      // 优先接 run-node 或输入包，避免挂接孤立杂项过多
      const preferred = roots.filter((n) => n.type === 'run-node' || n.isInput || n.type === 'ac')
      const targets = (preferred.length ? preferred : roots).slice(0, 8)
      for (const t of targets) {
        workingEdges.push({ id: `req:${t.id}`, from: reqNode.id, to: t.id, rel: 'derives', weight: 1 })
      }
    }
  }

  // Step 7: 破除残余小环 + 对 derives 边执行传递约简（保留 100% 可达性）
  const nodeList = [...visibleIds].map((id) => compactNodesMap.get(id)!)
  const adj = new Map<string, Set<string>>(nodeList.map((n) => [n.id, new Set()]))
  for (const e of workingEdges) adj.get(e.from)?.add(e.to)

  // 计算任意两点的非直连可达性（跳过直连边 u -> v 时能否经 >=2 步到达 v）
  const canReachWithoutDirect = (start: string, target: string): boolean => {
    const visited = new Set<string>([start])
    const queue: string[] = []
    for (const next of adj.get(start) ?? []) {
      if (next === target) continue
      visited.add(next)
      queue.push(next)
    }
    while (queue.length) {
      const cur = queue.shift()!
      for (const next of adj.get(cur) ?? []) {
        if (next === target) return true
        if (!visited.has(next)) {
          visited.add(next)
          queue.push(next)
        }
      }
    }
    return false
  }

  const finalEdges: CompactTraceEdge[] = []
  let reducedEdges = 0
  // 先保留所有语义强边（covers/implements/verifies/judged/produced），再筛选 derives
  const semantic = workingEdges.filter((e) => e.rel !== 'derives')
  const derives = workingEdges.filter((e) => e.rel === 'derives')
  for (const e of semantic) finalEdges.push(e)

  // 按边权从小到大尝试约简冗余 derives 边
  derives.sort((a, b) => a.weight - b.weight)
  for (const e of derives) {
    // 若同时存在反向边导致 2-环，保留权重更大或按节点类型顺向的一侧
    if (adj.get(e.to)?.has(e.from)) {
      const fromN = compactNodesMap.get(e.from)!
      const toN = compactNodesMap.get(e.to)!
      const reverseEdge = workingEdges.find((x) => x.from === e.to && x.to === e.from)
      const preferReverse = reverseEdge && (reverseEdge.rel !== 'derives' || reverseEdge.weight > e.weight || (reverseEdge.weight === e.weight && TYPE_ORDER[fromN.type] > TYPE_ORDER[toN.type]))
      if (preferReverse) {
        adj.get(e.from)?.delete(e.to)
        reducedEdges++
        continue
      }
    }
    if (canReachWithoutDirect(e.from, e.to)) {
      adj.get(e.from)?.delete(e.to)
      reducedEdges++
      continue
    }
    finalEdges.push(e)
  }

  // 重新赋予稳定短 ID
  const stableEdges = finalEdges.map((e, idx) => ({ ...e, id: `e-${idx}` }))

  return {
    nodes: nodeList,
    edges: stableEdges,
    stats: {
      rawNodes,
      rawEdges,
      compactNodes: nodeList.length,
      compactEdges: stableEdges.length,
      foldedVersions,
      bundledFiles,
      reducedEdges: Math.max(0, rawEdges - stableEdges.length),
      inputBundles: inputBundleCount,
      verifyNodes: verifyNodeCount,
    },
    directLinks: {
      upstream: directUpstream,
      downstream: directDownstream,
    },
  }
}

/** 计算某个节点在当前图中的完整上下游因果链（祖先 + 后代）。 */
export function causalSubgraph(edges: CompactTraceEdge[], focusId: string): { nodes: Set<string>; edges: Set<string> } {
  const upAdj = new Map<string, CompactTraceEdge[]>()
  const downAdj = new Map<string, CompactTraceEdge[]>()
  for (const e of edges) {
    const u = upAdj.get(e.to) ?? []
    u.push(e)
    upAdj.set(e.to, u)
    const d = downAdj.get(e.from) ?? []
    d.push(e)
    downAdj.set(e.from, d)
  }
  const nodes = new Set<string>([focusId])
  const edgeIds = new Set<string>()
  const walk = (adj: Map<string, CompactTraceEdge[]>, nextOf: (e: CompactTraceEdge) => string) => {
    const seen = new Set<string>([focusId])
    const queue = [focusId]
    while (queue.length) {
      const cur = queue.shift()!
      for (const e of adj.get(cur) ?? []) {
        edgeIds.add(e.id)
        const nxt = nextOf(e)
        nodes.add(nxt)
        if (!seen.has(nxt)) {
          seen.add(nxt)
          queue.push(nxt)
        }
      }
    }
  }
  walk(upAdj, (e) => e.from)
  walk(downAdj, (e) => e.to)
  return { nodes, edges: edgeIds }
}

/** 在压缩节点与分组内部成员中检索关键字，返回每个匹配节点命中的成员数。 */
export function matchTraceQuery(nodes: CompactTraceNode[], query: string): Map<string, number> {
  const q = query.trim().toLowerCase()
  const hits = new Map<string, number>()
  if (!q) return hits
  for (const n of nodes) {
    const memberHits = n.members.filter((m) => (m.path ?? m.label).toLowerCase().includes(q)).length
    const selfHit = n.label.toLowerCase().includes(q) || n.full.toLowerCase().includes(q) || (n.groupDir?.toLowerCase().includes(q) ?? false)
    if (memberHits > 0 || selfHit) hits.set(n.id, Math.max(memberHits, selfHit ? 1 : 0))
  }
  return hits
}
