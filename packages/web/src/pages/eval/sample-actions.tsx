import type { EvalTarget } from '@meshonal/core'
import { useAsync, type DataSource } from '../../api'
import { Link } from '../../lib/router'

type Source = { checkpoint?: string; defects?: string }

export async function findSampleSource(ds: Pick<DataSource, 'runs' | 'run' | 'node'>, target?: EvalTarget): Promise<Source> {
  if (target?.kind === 'skill') return {}
  const recent = (await ds.runs())
    .filter((r) => r.kind !== 'task' && (!target || r.workflowId === target.workflowId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 4)
  // 只给确实存在评审快照的运行提供直达链接，避免跳到未显示「检查点」的节点。
  const sources = await Promise.all(recent.map(async (run) => {
    const graph = (await ds.run(run.runId).catch(() => undefined))?.graph
    const node = graph?.nodes.find((n) => n.status !== 'pending' && (target ? n.id === target.nodeId : n.kind === 'review'))
    if (!node) return undefined
    const defects = `/req/${encodeURIComponent(run.requirementId)}?tab=defects`
    if (node.kind !== 'review') return { defects }
    const detail = await ds.node(run.runId, node.id).catch(() => undefined)
    const ready = detail?.checkpoints?.some((c) => c.role === 'reviewer' && c.status === 'done' && c.snapshot && c.record &&
      !c.record.issues.some((i) => i.severity === 'major' || i.severity === 'blocker'))
    return {
      defects,
      checkpoint: ready ? `/run/${encodeURIComponent(run.runId)}?node=${encodeURIComponent(node.id)}&dtab=checkpoints` : undefined,
    }
  }))
  return sources.find((item) => item?.checkpoint) ?? sources.find(Boolean) ?? {}
}

export function SampleActions({ target, example }: { target?: EvalTarget; example?: string }) {
  const q = useAsync((ds) => findSampleSource(ds, target), [target])
  return (
    <div className="ev-sample-actions">
      {q.data?.checkpoint && <Link className="btn btn-sm btn-primary" to={q.data.checkpoint}>去评审检查点</Link>}
      {q.data?.defects && <Link className="btn btn-sm" to={q.data.defects}>查看需求缺陷</Link>}
      {example && <Link className="btn btn-sm" to={`/eval?tab=runs&new=${encodeURIComponent(example)}`}>切换到有样本的目标</Link>}
      {!q.loading && !q.data?.defects && target?.kind !== 'skill' && <Link className="btn btn-sm" to="/requirements">从需求查找评审或缺陷</Link>}
      <Link className="btn btn-sm" to="/eval?tab=suites">查看基准套件</Link>
    </div>
  )
}
