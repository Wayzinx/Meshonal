import type { GraphEdge } from '@meshonal/core'

/** 占哪几个阶段：起止序号，两端都含。 */
export type StageSpan = [first: number, last: number]
export interface StagedNode {
  id: string
  stage?: string
  parent?: string
}

/**
 * 每个节点归到哪些阶段（画布与时间视图共用）。写了阶段的就是那一个；循环这类容器没写时，横跨里面步骤所在的阶段；
 * 还没有归属的跟着最近的上游，没有上游就跟着最近的下游，再不行跟着所在容器。仍归不到的不返回，由调用方放进「其他」。
 */
export function stageSpans(nodes: StagedNode[], edges: Array<Pick<GraphEdge, 'from' | 'to' | 'kind'>>, stageIds: string[]): Map<string, StageSpan> {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const spans = new Map<string, StageSpan>()
  for (const { id, stage } of nodes) {
    const at = stage === undefined ? -1 : stageIds.indexOf(stage)
    if (at >= 0) spans.set(id, [at, at])
  }
  const declared = [...spans.keys()]
  const own = new Set(declared)
  for (const id of declared) {
    const [at] = spans.get(id)!
    for (let parent = byId.get(id)!.parent; parent && !own.has(parent); parent = byId.get(parent)?.parent) {
      const [first, last] = spans.get(parent) ?? [at, at]
      spans.set(parent, [Math.min(first, at), Math.max(last, at)])
    }
  }

  const before = new Map<string, string[]>()
  const after = new Map<string, string[]>()
  for (const { from, to, kind } of edges) {
    if (kind === 'route') continue
    before.set(to, [...(before.get(to) ?? []), from])
    after.set(from, [...(after.get(from) ?? []), to])
  }
  const known = new Map(spans)
  const nearest = (id: string, next: Map<string, string[]>): StageSpan[] => {
    const seen = new Set([id])
    for (let layer = next.get(id) ?? []; layer.length; ) {
      const found = layer.map((item) => known.get(item)).filter((span) => span !== undefined)
      if (found.length) return found
      layer.forEach((item) => seen.add(item))
      layer = [...new Set(layer.flatMap((item) => next.get(item) ?? []))].filter((item) => !seen.has(item))
    }
    return []
  }
  for (const { id } of nodes) {
    if (known.has(id)) continue
    const upstream = nearest(id, before).map(([, last]) => last)
    const downstream = upstream.length ? [] : nearest(id, after).map(([first]) => first)
    if (upstream.length) spans.set(id, [Math.max(...upstream), Math.max(...upstream)])
    else if (downstream.length) spans.set(id, [Math.min(...downstream), Math.min(...downstream)])
  }
  for (const { id } of nodes) {
    for (let parent = byId.get(id)!.parent; parent && !spans.has(id); parent = byId.get(parent)?.parent) {
      const span = spans.get(parent)
      if (span) spans.set(id, [span[0], span[0]])
    }
  }
  return spans
}
