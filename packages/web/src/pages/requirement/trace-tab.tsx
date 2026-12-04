import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react'
import {
  ArrowDownRight,
  ArrowUpLeft,
  CheckCircle2,
  ExternalLink,
  EyeOff,
  FileText,
  FolderOpen,
  GitBranch,
  ListTree,
  Network,
  Search,
  Target,
  X,
} from 'lucide-react'
import type { RequirementMetrics, TraceNodeType } from '@meshonal/core'
import { useAsync } from '../../api'
import { EmptyState, ErrorState, Skeleton } from '../../components/ui'
import { navigate } from '../../lib/router'
import { useIsDark } from '../../lib/theme'
import {
  causalSubgraph,
  compactTraceGraph,
  matchTraceQuery,
  type CompactTraceNode,
  type CompactTraceResult,
  type TraceRel,
  type TraceViewMode,
} from './trace-compact'
import './trace-tab.css'

const TYPE_META: Record<TraceNodeType, { label: string; color: string; col: number }> = {
  requirement: { label: '需求', color: 'var(--accent)', col: 0 },
  'run-node': { label: '步骤', color: 'var(--c-1)', col: 1 },
  artifact: { label: '产物', color: 'var(--c-7)', col: 2 },
  ac: { label: 'AC', color: 'var(--c-6)', col: 3 },
  case: { label: '用例', color: 'var(--c-2)', col: 4 },
  task: { label: '任务', color: 'var(--c-4)', col: 4 },
  code: { label: '代码', color: 'var(--c-7)', col: 5 },
  evidence: { label: '证据', color: 'var(--c-3)', col: 5 },
  verdict: { label: '判决', color: 'var(--c-5)', col: 6 },
}

const REL_COLOR: Record<TraceRel, string> = {
  derives: 'var(--border-strong)',
  produced: 'var(--c-1)',
  covers: 'var(--c-2)',
  implements: 'var(--c-4)',
  verifies: 'var(--c-3)',
  judged: 'var(--c-5)',
}
const REL_LABEL: Record<TraceRel, string> = {
  derives: '派生',
  produced: '产出',
  covers: '覆盖',
  implements: '实现',
  verifies: '验证',
  judged: '判决',
}

const STATUS_TONE: Record<string, string> = {
  passed: 'success',
  covered: 'success',
  done: 'success',
  delivered: 'success',
  fixed: 'success',
  failed: 'failed',
  partial: 'waiting',
  uncovered: 'pending',
  active: 'running',
  changed: 'running',
}

interface FlowNodeData extends Record<string, unknown> {
  node: CompactTraceNode
  selected: boolean
  matchCount: number
}

type TNode = Node<FlowNodeData, 'trace'>

function TraceNodeCard({ data }: NodeProps<TNode>) {
  const { node, selected, matchCount } = data
  const meta = TYPE_META[node.type]
  const tone = node.status ? STATUS_TONE[node.status] : undefined
  const cls = [
    'trace-node-v2',
    node.isGroup ? 'is-group' : '',
    selected ? 'is-selected' : '',
    matchCount > 0 ? 'is-match' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={cls} style={{ '--t-color': meta.color } as CSSProperties} title={node.full}>
      <Handle type="target" position={Position.Left} />
      <span className="trace-type">{meta.label}</span>
      <div className="trace-node-body">
        <span className="trace-node-title">{node.label}</span>
        {node.sublabel && (
          <span className="trace-node-sub">
            {node.isGroup && <FolderOpen />}
            {node.sublabel}
          </span>
        )}
      </div>
      {node.isGroup && <span className="trace-node-badge">{node.memberCount}</span>}
      {tone && (
        <span
          className="trace-status"
          style={{ background: tone === 'pending' ? 'var(--st-pending)' : `var(--st-${tone})` }}
          title={node.status}
        />
      )}
      {matchCount > 0 && <span className="trace-node-match">命中 {matchCount}</span>}
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

const nodeTypes = { trace: TraceNodeCard }

function stageHint(n: CompactTraceNode): number {
  if (n.type === 'requirement') return 0
  if (n.isInput) return 2
  if (n.type === 'ac') return 8
  if (n.type === 'case') return 9
  if (n.type === 'verdict') return 9
  if (n.type === 'evidence') return 7
  if (n.type === 'code') return 6
  if (n.type === 'task') return 5
  const s = n.label.toLowerCase()
  if (n.type === 'run-node') {
    if (/prepare|preflight|collect|smoke|confirm/.test(s)) return 1
    if (/^scope$|plan|brief|investigate/.test(s)) return 3
    if (/scope-review/.test(s)) return 5
    if (/execute|implement|code|^task$|lead/.test(s)) return 6
    if (/analyze|report-review|review|audit/.test(s)) return 8
    return 5
  }
  if (/^test-plan|^spec/.test(s)) return 4
  if (/^reviews\/scope/.test(s)) return 5
  if (/^reports/.test(s)) return 7
  if (/^reviews/.test(s)) return 8
  return 5
}

/**
 * 蒸馏后图谱的清晰分层布局：
 * - 带破环 Kahn 拓扑分层（遇到跨运行的反向依赖环时，按语义阶段顺序选最早节点继续推进，避免多个 run-node 全部挤在同一列）；
 * - 紧凑卡片尺寸（204×40）与前后 6 轮重心排序，保证左到右主链路清晰可读。
 */
function layoutCompact(compact: CompactTraceResult): { nodes: TNode[]; edges: Edge[] } {
  const W = 204
  const H = 40
  const GX = 48
  const GY = 10

  const byId = new Map(compact.nodes.map((n) => [n.id, n]))
  const hint = (id: string) => {
    const n = byId.get(id)
    return n ? stageHint(n) : 5
  }

  const ids = compact.nodes.map((n) => n.id)
  const succ = new Map(ids.map((id) => [id, [] as string[]]))
  const pred = new Map(ids.map((id) => [id, [] as string[]]))

  for (const e of compact.edges) {
    succ.get(e.from)?.push(e.to)
    pred.get(e.to)?.push(e.from)
  }

  // 带破环的 Kahn 最长路径分层：无入度节点优先，遇到环时挑语义最靠前且入度最小的未排节点破环继续
  const rank = new Map<string, number>()
  const indeg = new Map(ids.map((id) => [id, pred.get(id)!.length]))
  const unranked = new Set(ids)
  const queue = ids
    .filter((id) => indeg.get(id) === 0)
    .sort((a, b) => hint(a) - hint(b))
  for (const id of queue) {
    rank.set(id, byId.get(id)?.type === 'requirement' ? 0 : 1)
    unranked.delete(id)
  }

  const pushReady = (nodeId: string) => {
    for (const t of succ.get(nodeId)!) {
      if (!unranked.has(t)) continue
      rank.set(t, Math.max(rank.get(t) ?? 0, (rank.get(nodeId) ?? 0) + 1))
      const nextDeg = (indeg.get(t) ?? 1) - 1
      indeg.set(t, nextDeg)
      if (nextDeg <= 0) {
        unranked.delete(t)
        queue.push(t)
      }
    }
  }

  while (queue.length || unranked.size) {
    if (queue.length === 0) {
      // 破环：选语义阶段最靠前、剩余入度最小的节点作为下一层起点
      const next = [...unranked].sort((a, b) => hint(a) - hint(b) || (indeg.get(a) ?? 0) - (indeg.get(b) ?? 0))[0]!
      const rankedPreds = pred.get(next)!.filter((p) => !unranked.has(p))
      const baseRank = rankedPreds.length ? Math.max(...rankedPreds.map((p) => rank.get(p) ?? 0)) + 1 : Math.max(1, hint(next))
      rank.set(next, Math.max(rank.get(next) ?? 0, baseRank))
      unranked.delete(next)
      queue.push(next)
    }
    const id = queue.shift()!
    pushReady(id)
  }

  // 把没有上游的非需求节点贴到其最早下游的左侧一列
  for (const id of ids) {
    const next = succ.get(id)!
    if (pred.get(id)!.length === 0 && next.length && byId.get(id)?.type !== 'requirement') {
      const minNext = Math.min(...next.map((t) => rank.get(t)!))
      rank.set(id, Math.max(0, minNext - 1))
    }
  }

  const columns = new Map<number, string[]>()
  for (const id of ids) {
    const r = rank.get(id)!
    const list = columns.get(r) ?? []
    list.push(id)
    columns.set(r, list)
  }

  const order = [...columns.keys()]
    .sort((a, b) => a - b)
    .map((r) => columns.get(r)!.sort((a, b) => hint(a) - hint(b) || byId.get(a)!.label.localeCompare(byId.get(b)!.label)))

  const pos = new Map<string, number>()
  const index = () => order.forEach((c) => c.forEach((id, i) => pos.set(id, i)))
  index()

  const center = (id: string, side: Map<string, string[]>) => {
    const ns = (side.get(id) ?? []).filter((n) => pos.has(n))
    return ns.length ? ns.reduce((s, n) => s + pos.get(n)!, 0) / ns.length : pos.get(id)!
  }

  for (let pass = 0; pass < 6; pass++) {
    const forward = pass % 2 === 0
    const seq = forward ? order : [...order].reverse()
    for (const c of seq) {
      const side = forward ? pred : succ
      const key = new Map(c.map((id) => [id, center(id, side)]))
      c.sort((a, b) => key.get(a)! - key.get(b)!)
      c.forEach((id, i) => pos.set(id, i))
    }
  }

  const maxH = Math.max(1, ...order.map((c) => c.length * (H + GY)))
  const nodes: TNode[] = []
  order.forEach((c, ci) => {
    const h = c.length * (H + GY)
    c.forEach((id, i) => {
      const n = byId.get(id)!
      nodes.push({
        id,
        type: 'trace',
        position: { x: ci * (W + GX), y: (maxH - h) / 2 + i * (H + GY) },
        data: { node: n, selected: false, matchCount: 0 },
        width: W,
        height: H,
        draggable: false,
      })
    })
  })

  const edges: Edge[] = compact.edges.map((e) => {
    const stroke = REL_COLOR[e.rel]
    const heavy = e.weight >= 10
    const isBack = (rank.get(e.from) ?? 0) >= (rank.get(e.to) ?? 0)
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      type: 'default',
      markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: stroke },
      style: {
        stroke,
        strokeWidth: heavy ? 1.75 : 1.3,
        strokeDasharray: isBack ? '4 3' : undefined,
        opacity: isBack ? 0.35 : e.rel === 'derives' ? 0.65 : 0.85,
      },
      label: e.rel === 'derives' || e.rel === 'produced' ? undefined : REL_LABEL[e.rel],
      labelStyle: { fontSize: 10, fill: 'var(--text-3)' },
      labelBgStyle: { fill: 'var(--surface)' },
      labelBgPadding: [4, 2] as [number, number],
    }
  })

  return { nodes, edges }
}

function AcCards({ m }: { m: RequirementMetrics }) {
  const list = m.acCoverage ?? []
  if (list.length === 0) return null
  const STATUS = {
    covered: { label: '已覆盖', tone: 'success' },
    partial: { label: '部分通过', tone: 'waiting' },
    uncovered: { label: '未覆盖', tone: 'pending' },
  } as const
  return (
    <div className="ac-grid">
      {list.map((a) => {
        const s = STATUS[a.status]
        const reason =
          a.status === 'uncovered'
            ? a.cases === 0
              ? '没有用例映射到这条 AC'
              : '用例尚未执行'
            : a.failed > 0
              ? `${a.failed} 条用例未通过`
              : a.passed < a.cases
                ? `${a.cases - a.passed} 条用例未执行`
                : '全部用例通过'
        return (
          <div key={a.ac} className={`card ac-card ac-${a.status}`}>
            <div className="ac-head">
              <span className="mono ac-id">{a.ac}</span>
              <span
                className="ac-status"
                style={{
                  color: s.tone === 'pending' ? 'var(--text-3)' : `var(--st-${s.tone})`,
                  background: s.tone === 'pending' ? 'var(--surface-hover)' : `var(--st-${s.tone}-soft)`,
                }}
              >
                {s.label}
              </span>
            </div>
            <div className="ac-title">{a.title}</div>
            <div className="ac-bar">
              <span style={{ flex: a.passed, background: 'var(--st-success)' }} />
              <span style={{ flex: a.failed, background: 'var(--st-failed)' }} />
              <span
                style={{
                  flex: Math.max(0, a.cases - a.passed - a.failed) || (a.cases === 0 ? 1 : 0),
                  background: 'var(--bg-sunken)',
                }}
              />
            </div>
            <div className="ac-nums">
              <span>
                用例 <b className="num">{a.cases}</b>
              </span>
              <span>
                通过 <b className="num" style={{ color: 'var(--st-success)' }}>{a.passed}</b>
              </span>
              <span>
                未通过 <b className="num" style={{ color: a.failed ? 'var(--st-failed)' : undefined }}>{a.failed}</b>
              </span>
            </div>
            <div className="ac-reason">{reason}</div>
          </div>
        )
      })}
    </div>
  )
}

function TraceInspector({
  reqId,
  node,
  compact,
  initialFilter,
  onSelect,
  onClose,
}: {
  reqId: string
  node: CompactTraceNode
  compact: CompactTraceResult
  initialFilter: string
  onSelect: (id: string) => void
  onClose: () => void
}) {
  const [memberFilter, setMemberFilter] = useState(initialFilter)
  const [limit, setLimit] = useState(40)
  const [showRawLinks, setShowRawLinks] = useState(false)
  useEffect(() => {
    setMemberFilter(initialFilter)
    setLimit(40)
    setShowRawLinks(false)
  }, [node.id, initialFilter])

  const meta = TYPE_META[node.type]
  const nodeMap = useMemo(() => new Map(compact.nodes.map((n) => [n.id, n])), [compact.nodes])

  // 默认展示去噪后的主链路上下游（精简可读），可按需展开原始未约简的全量关联
  const primaryUp = useMemo(
    () => compact.edges.filter((e) => e.to === node.id && nodeMap.has(e.from)).map((e) => ({ id: e.from, rel: e.rel, weight: e.weight })),
    [compact.edges, node.id, nodeMap],
  )
  const primaryDown = useMemo(
    () => compact.edges.filter((e) => e.from === node.id && nodeMap.has(e.to)).map((e) => ({ id: e.to, rel: e.rel, weight: e.weight })),
    [compact.edges, node.id, nodeMap],
  )
  const rawUp = useMemo(
    () => (compact.directLinks.upstream.get(node.id) ?? []).filter((l) => nodeMap.has(l.id)).sort((a, b) => b.weight - a.weight),
    [compact.directLinks.upstream, node.id, nodeMap],
  )
  const rawDown = useMemo(
    () => (compact.directLinks.downstream.get(node.id) ?? []).filter((l) => nodeMap.has(l.id)).sort((a, b) => b.weight - a.weight),
    [compact.directLinks.downstream, node.id, nodeMap],
  )
  const up = showRawLinks ? rawUp : primaryUp
  const down = showRawLinks ? rawDown : primaryDown
  const hasMoreRaw = rawUp.length > primaryUp.length || rawDown.length > primaryDown.length

  const filteredMembers = useMemo(() => {
    const q = memberFilter.trim().toLowerCase()
    if (!q) return node.members
    return node.members.filter((m) => (m.path ?? m.label).toLowerCase().includes(q))
  }, [node.members, memberFilter])

  const openArtifact = (path: string) => navigate(`/req/${encodeURIComponent(reqId)}?tab=artifacts&path=${encodeURIComponent(path)}`)
  const openRunTrace = (runId: string, nodeId: string) =>
    navigate(`/run/${encodeURIComponent(runId)}?view=trace&node=${encodeURIComponent(nodeId)}`)

  return (
    <aside className="trace-inspector">
      <div className="trace-inspector-head">
        <div className="trace-inspector-title-wrap">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="trace-type" style={{ '--t-color': meta.color } as CSSProperties}>
              {meta.label}
            </span>
            {node.versions && node.versions.length > 0 && (
              <span className="faint" style={{ fontSize: 11 }}>
                {node.versions.length > 1 ? `v1 – v${node.versions.at(-1)}（共 ${node.versions.length} 版）` : `v${node.versions[0]}`}
              </span>
            )}
            {node.runs && node.runs.length > 0 && (
              <span className="faint" style={{ fontSize: 11 }}>
                {node.runs.length} 次运行
              </span>
            )}
          </div>
          <div className="trace-inspector-title">{node.full}</div>
        </div>
        <button type="button" className="trace-inspector-close" onClick={onClose} title="关闭检查器">
          <X size={15} />
        </button>
      </div>

      {((!node.isGroup && node.ref?.path) || (node.runs && node.runs.length > 0)) && (
        <div className="trace-inspector-actions">
          {!node.isGroup && node.ref?.path && (
            <button type="button" className="trace-action-btn" onClick={() => openArtifact(node.ref!.path)}>
              <ExternalLink />
              打开产物
            </button>
          )}
          {node.runs?.[0]?.runId && (
            <button
              type="button"
              className="trace-action-btn"
              onClick={() => openRunTrace(node.runs![0]!.runId, node.runs![0]!.nodeId)}
            >
              <GitBranch />
              查看最新执行轨迹
            </button>
          )}
        </div>
      )}

      <div className="trace-inspector-scroll">
        {node.runs && node.runs.length > 1 && (
          <div>
            <div className="trace-sec-title">
              <span>关联运行记录</span>
              <span>{node.runs.length}</span>
            </div>
            <div className="trace-member-list">
              {node.runs.slice(0, 8).map((r) => (
                <button
                  key={`${r.runId}:${r.nodeId}`}
                  type="button"
                  className="trace-member-row"
                  onClick={() => openRunTrace(r.runId, r.nodeId)}
                >
                  <GitBranch />
                  <span className="trace-member-path mono">{r.runId}</span>
                  <span className="trace-member-ver">轨迹 →</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="trace-sec-title">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <ArrowUpLeft size={12} /> 上游来源
            </span>
            <span>{up.length}</span>
          </div>
          {up.length === 0 ? (
            <div className="faint" style={{ fontSize: 12 }}>
              无上游节点（源头）
            </div>
          ) : (
            <div className="trace-link-list">
              {up.map((l) => {
                const target = nodeMap.get(l.id)!
                const color = REL_COLOR[l.rel]
                return (
                  <button key={`${l.id}:${l.rel}`} type="button" className="trace-link-item" onClick={() => onSelect(l.id)}>
                    <span
                      className="trace-link-rel"
                      style={{ color, background: `color-mix(in oklch, ${color} 14%, transparent)` }}
                    >
                      {REL_LABEL[l.rel]}
                    </span>
                    <span className="trace-link-name">{target.label}</span>
                    {l.weight > 1 && <span className="trace-link-weight">×{l.weight}</span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div>
          <div className="trace-sec-title">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <ArrowDownRight size={12} /> {showRawLinks ? '全部原始下游' : '主链路下游'}
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {hasMoreRaw && (
                <button
                  type="button"
                  className="trace-inline-toggle"
                  onClick={() => setShowRawLinks((v) => !v)}
                >
                  {showRawLinks ? '仅看主链路' : `展开原始 (${rawUp.length + rawDown.length})`}
                </button>
              )}
              <span>{down.length}</span>
            </span>
          </div>
          {down.length === 0 ? (
            <div className="faint" style={{ fontSize: 12 }}>
              无下游节点（终端交付）
            </div>
          ) : (
            <div className="trace-link-list">
              {down.map((l) => {
                const target = nodeMap.get(l.id)!
                const color = REL_COLOR[l.rel]
                return (
                  <button key={`${l.id}:${l.rel}`} type="button" className="trace-link-item" onClick={() => onSelect(l.id)}>
                    <span
                      className="trace-link-rel"
                      style={{ color, background: `color-mix(in oklch, ${color} 14%, transparent)` }}
                    >
                      {REL_LABEL[l.rel]}
                    </span>
                    <span className="trace-link-name">{target.label}</span>
                    {l.weight > 1 && <span className="trace-link-weight">×{l.weight}</span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {node.isGroup && (
          <div>
            <div className="trace-sec-title">
              <span>目录内文件</span>
              <span>
                {filteredMembers.length} / {node.memberCount}
              </span>
            </div>
            <input
              type="text"
              className="trace-member-filter"
              value={memberFilter}
              onChange={(e) => {
                setMemberFilter(e.target.value)
                setLimit(40)
              }}
              placeholder="筛选此目录内文件…"
            />
            <div className="trace-member-list">
              {filteredMembers.slice(0, limit).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="trace-member-row"
                  onClick={() => m.path && openArtifact(m.path)}
                  title={m.path ?? m.label}
                >
                  <FileText />
                  <span className="trace-member-path">{m.label}</span>
                  {m.version !== undefined && (
                    <span className="trace-member-ver">
                      v{m.version}
                      {m.versions.length > 1 ? ` (${m.versions.length}版)` : ''}
                    </span>
                  )}
                </button>
              ))}
              {filteredMembers.length === 0 && (
                <div className="faint" style={{ fontSize: 12, padding: '6px 0' }}>
                  没有匹配的文件
                </div>
              )}
            </div>
            {filteredMembers.length > limit && (
              <button type="button" className="trace-more-btn" onClick={() => setLimit((v) => v + 60)}>
                加载更多（剩余 {filteredMembers.length - limit} 项）
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}

function TraceMatrixView({
  reqId,
  compact,
  selectedId,
  query,
  matchHits,
  onSelect,
}: {
  reqId: string
  compact: CompactTraceResult
  selectedId?: string
  query: string
  matchHits: Map<string, number>
  onSelect: (id: string) => void
}) {
  const sections = useMemo(() => {
    const groups: Array<{ title: string; items: CompactTraceNode[] }> = [
      { title: '需求与验收标准', items: [] },
      { title: '执行步骤', items: [] },
      { title: '核心产物与代码', items: [] },
      { title: '证据、用例与判决', items: [] },
      { title: '输入物料', items: [] },
    ]
    const hasQuery = query.trim().length > 0
    for (const n of compact.nodes) {
      if (hasQuery && !matchHits.has(n.id)) continue
      if (n.type === 'requirement' || n.type === 'ac') groups[0]!.items.push(n)
      else if (n.type === 'run-node') groups[1]!.items.push(n)
      else if (n.isInput) groups[4]!.items.push(n)
      else if (n.type === 'evidence' || n.type === 'case' || n.type === 'verdict') groups[3]!.items.push(n)
      else groups[2]!.items.push(n)
    }
    return groups.filter((g) => g.items.length > 0)
  }, [compact.nodes, query, matchHits])

  if (sections.length === 0) {
    return (
      <div className="card" style={{ flex: 1 }}>
        <EmptyState compact icon={Search} title="没有匹配的追溯节点" body="换个关键词，或清空上方筛选条件。" />
      </div>
    )
  }

  return (
    <div className="trace-matrix">
      {sections.map((sec) => (
        <div key={sec.title} className="trace-matrix-group">
          <div className="trace-matrix-head">
            <span>{sec.title}</span>
            <span>{sec.items.length} 项</span>
          </div>
          <div className="trace-matrix-rows">
            {sec.items.map((n) => {
              const meta = TYPE_META[n.type]
              const upCount = compact.directLinks.upstream.get(n.id)?.length ?? 0
              const downCount = compact.directLinks.downstream.get(n.id)?.length ?? 0
              return (
                <div
                  key={n.id}
                  className={`trace-matrix-row ${selectedId === n.id ? 'is-selected' : ''}`}
                  onClick={() => onSelect(n.id)}
                >
                  <span className="trace-type" style={{ '--t-color': meta.color } as CSSProperties}>
                    {meta.label}
                  </span>
                  <span className="trace-matrix-name" title={n.full}>
                    {n.label}
                  </span>
                  <span className="trace-matrix-meta">{n.sublabel ?? (n.versions?.length ? `v${n.versions.at(-1)}` : '—')}</span>
                  <span className="trace-matrix-meta">
                    上游 {upCount} · 下游 {downCount}
                  </span>
                  <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                    {!n.isGroup && n.ref?.path && (
                      <button
                        type="button"
                        className="trace-action-btn"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          navigate(`/req/${encodeURIComponent(reqId)}?tab=artifacts&path=${encodeURIComponent(n.ref!.path)}`)
                        }}
                      >
                        产物
                      </button>
                    )}
                    {n.runs?.[0]?.runId && (
                      <button
                        type="button"
                        className="trace-action-btn"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          navigate(`/run/${encodeURIComponent(n.runs![0]!.runId)}?view=trace&node=${encodeURIComponent(n.runs![0]!.nodeId)}`)
                        }}
                      >
                        轨迹
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

export function TraceTab({ id }: { id: string }) {
  const dark = useIsDark()
  const q = useAsync(async (ds) => {
    const [trace, metrics] = await Promise.all([ds.trace(id), ds.metrics(id)])
    return { trace, metrics }
  }, [id])

  const [mode, setMode] = useState<TraceViewMode>('lineage')
  const [hideInputs, setHideInputs] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string>()
  const rfRef = useRef<ReactFlowInstance<TNode, Edge> | null>(null)

  const compact = useMemo(
    () => (q.data ? compactTraceGraph(q.data.trace, { mode: mode === 'verify' ? 'verify' : 'lineage', hideInputs }) : null),
    [q.data, mode, hideInputs],
  )

  const baseFlow = useMemo(() => (compact && mode !== 'list' ? layoutCompact(compact) : null), [compact, mode])

  const matchHits = useMemo(() => (compact ? matchTraceQuery(compact.nodes, query) : new Map<string, number>()), [compact, query])

  // 当切换模式导致已选节点不可见时清空选中
  const activeSelectedId = selectedId && compact?.nodes.some((n) => n.id === selectedId) ? selectedId : undefined

  const causal = useMemo(
    () => (compact && activeSelectedId ? causalSubgraph(compact.edges, activeSelectedId) : null),
    [compact, activeSelectedId],
  )

  const styledFlow = useMemo(() => {
    if (!baseFlow) return null
    const hasQuery = query.trim().length > 0
    const nodes: TNode[] = baseFlow.nodes.map((n) => {
      const hit = matchHits.get(n.id) ?? 0
      const selected = n.id === activeSelectedId
      const dim =
        (causal && !causal.nodes.has(n.id)) ||
        (!causal && hasQuery && hit === 0)
      return {
        ...n,
        className: dim ? 'dim' : undefined,
        data: { ...n.data, selected, matchCount: hit },
      }
    })
    const edges: Edge[] = baseFlow.edges.map((e) => {
      if (!causal) return e
      const onPath = causal.edges.has(e.id)
      return onPath
        ? { ...e, zIndex: 5, style: { ...e.style, strokeWidth: 2.3, opacity: 1 } }
        : { ...e, style: { ...e.style, opacity: 0.1 }, label: undefined }
    })
    return { nodes, edges }
  }, [baseFlow, causal, activeSelectedId, query, matchHits])

  // 模式或过滤切换时自动 fitView；仅调整可见范围且不把缩放压到看不清文字
  useEffect(() => {
    if (!rfRef.current || mode === 'list' || !baseFlow?.nodes.length) return
    const timer = window.setTimeout(() => {
      void rfRef.current?.fitView({ padding: 0.08, maxZoom: 1, minZoom: 0.56, duration: 180 })
    }, 30)
    return () => window.clearTimeout(timer)
  }, [mode, hideInputs, baseFlow?.nodes.length])

  const focusNode = (targetId: string) => {
    setSelectedId(targetId)
    if (mode !== 'list' && rfRef.current && baseFlow) {
      const n = baseFlow.nodes.find((item) => item.id === targetId)
      if (n) {
        void rfRef.current.setCenter(n.position.x + (n.width ?? 204) / 2, n.position.y + (n.height ?? 40) / 2, {
          zoom: Math.max(rfRef.current.getZoom(), 0.78),
          duration: 240,
        })
      }
    }
  }

  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data || !compact)
    return (
      <div className="ac-grid">
        {[0, 1, 2].map((i) => (
          <div key={i} className="card ac-card">
            <Skeleton w={60} h={12} />
            <Skeleton w="80%" h={12} style={{ marginTop: 12 }} />
            <Skeleton h={6} style={{ marginTop: 16 }} />
          </div>
        ))}
      </div>
    )

  const cov = q.data.metrics.acCoverage ?? []
  const covered = cov.filter((a) => a.status === 'covered').length
  const selectedNode = activeSelectedId ? compact.nodes.find((n) => n.id === activeSelectedId) : undefined
  const { stats } = compact

  return (
    <div className="trace-tab">
      {cov.length > 0 ? (
        <>
          <div className="section-head">
            <Target />
            <span className="card-title">验收标准覆盖</span>
            <span className="faint">
              {covered}/{cov.length} 条 AC 已覆盖并通过 · 准出以用例结论为准，不以节点 succeeded 为准
            </span>
          </div>
          <AcCards m={q.data.metrics} />
        </>
      ) : (
        <div className="trace-ac-empty">
          <Target />
          <span>
            <strong>验收标准覆盖</strong> · 当前尚无 AC（在 spec 产物里写入 <code className="mono">AC-&lt;n&gt;</code> 后自动关联覆盖率）
          </span>
        </div>
      )}

      <div className="section-head" style={{ marginTop: cov.length ? 8 : 0 }}>
        <Network />
        <span className="card-title">血缘与追溯</span>
        <span className="trace-stats-pill">
          <b>{stats.compactNodes}</b> 节点 · <b>{stats.compactEdges}</b> 条主链路
          {stats.reducedEdges > 0 && (
            <span
              className="trace-stats-reduced"
              title={`原始 ${stats.rawNodes} 节点 / ${stats.rawEdges} 条依赖：合并 ${stats.foldedVersions} 个历史版本、打包 ${stats.bundledFiles} 个批量文件、约简 ${stats.reducedEdges} 条冗余连线`}
            >
              已去噪 -{stats.reducedEdges.toLocaleString()} 条冗余线
            </span>
          )}
        </span>
        <span style={{ flex: 1 }} />
        <span className="trace-legend">
          {(['produced', 'derives', 'covers', 'implements', 'verifies', 'judged'] as const).map((r) => (
            <span key={r}>
              <i style={{ background: REL_COLOR[r] }} />
              {REL_LABEL[r]}
            </span>
          ))}
        </span>
      </div>

      <div className="trace-toolbar">
        <div className="trace-mode-switch" role="tablist" aria-label="追溯视图模式">
          <button
            type="button"
            className={`trace-mode-btn ${mode === 'lineage' ? 'active' : ''}`}
            onClick={() => setMode('lineage')}
          >
            <Network />
            主链路图
          </button>
          <button
            type="button"
            className={`trace-mode-btn ${mode === 'verify' ? 'active' : ''}`}
            onClick={() => setMode('verify')}
          >
            <CheckCircle2 />
            验证链
            {stats.verifyNodes > 0 && <span className="trace-pill-num">{stats.verifyNodes}</span>}
          </button>
          <button
            type="button"
            className={`trace-mode-btn ${mode === 'list' ? 'active' : ''}`}
            onClick={() => setMode('list')}
          >
            <ListTree />
            矩阵列表
          </button>
        </div>

        <div className="trace-search">
          <Search />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索节点或目录内文件名…"
          />
          {query && (
            <button type="button" className="trace-search-clear" onClick={() => setQuery('')} title="清空搜索">
              <X size={12} />
            </button>
          )}
        </div>

        {mode !== 'verify' && stats.inputBundles > 0 && (
          <button
            type="button"
            className={`trace-chip-toggle ${hideInputs ? 'active' : ''}`}
            onClick={() => setHideInputs((v) => !v)}
          >
            <EyeOff />
            {hideInputs ? '已隐藏输入物料' : `隐藏输入物料 (${stats.inputBundles})`}
          </button>
        )}

        {query.trim() && (
          <span className="faint" style={{ fontSize: 12 }}>
            命中 {matchHits.size} 个节点
          </span>
        )}
      </div>

      <div className="trace-stage">
        {mode === 'list' ? (
          <TraceMatrixView
            reqId={id}
            compact={compact}
            selectedId={activeSelectedId}
            query={query}
            matchHits={matchHits}
            onSelect={(nid) => setSelectedId(nid)}
          />
        ) : (
          <div className="card trace-canvas">
            {!styledFlow || styledFlow.nodes.length === 0 ? (
              <EmptyState
                icon={Network}
                title={mode === 'verify' ? '当前没有验证链节点' : '追溯图为空'}
                body={
                  mode === 'verify'
                    ? '产物里写入 AC- / TC- 编号或产生判决后，会自动形成验证链。'
                    : '产物里出现的 REQ- / AC- / TC- 编号与执行产出会自动连成追溯图。'
                }
              />
            ) : (
              <>
                <ReactFlow
                  nodes={styledFlow.nodes}
                  edges={styledFlow.edges}
                  nodeTypes={nodeTypes}
                  onInit={(rf) => {
                    rfRef.current = rf
                    void rf.fitView({ padding: 0.08, maxZoom: 1, minZoom: 0.56 })
                  }}
                  colorMode={dark ? 'dark' : 'light'}
                  nodesConnectable={false}
                  nodesDraggable={false}
                  onNodeClick={(_, n) => setSelectedId((cur) => (cur === n.id ? undefined : n.id))}
                  onPaneClick={() => setSelectedId(undefined)}
                  proOptions={{ hideAttribution: true }}
                  minZoom={0.2}
                  maxZoom={1.4}
                  panOnScroll
                >
                  <Background gap={18} size={1} color="var(--grid-dot)" />
                  <Controls showInteractive={false} position="bottom-left" orientation="horizontal" />
                </ReactFlow>
                <div className="trace-canvas-hint">
                  {activeSelectedId ? '已高亮完整上下游因果链 · 点空白处取消' : '点击任意节点或目录包查看血缘与内部文件'}
                </div>
              </>
            )}
          </div>
        )}

        {selectedNode && (
          <TraceInspector
            reqId={id}
            node={selectedNode}
            compact={compact}
            initialFilter={query}
            onSelect={focusNode}
            onClose={() => setSelectedId(undefined)}
          />
        )}
      </div>
    </div>
  )
}
