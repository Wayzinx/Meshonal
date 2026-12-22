import type { GraphEdge, GraphNode, StageDef } from '@meshonal/core'
import { describe, expect, it } from 'vitest'
import { layoutRun } from './dag-layout'

const stages: StageDef[] = ['execute', 'bug', 'monitor', 'retest', 'release'].map((id) => ({ id, title: id }))
const node = (id: string, extra: Partial<GraphNode> = {}) => ({ id, title: id, kind: 'agent', status: 'succeeded', needs: [], ...extra }) as GraphNode
const dep = (from: string, to: string): GraphEdge => ({ from, to, kind: 'dep' })
const box = (layout: ReturnType<typeof layoutRun>, id: string) => {
  const n = layout.nodes.find((item) => item.id === id)!
  const parent = n.parentId ? layout.nodes.find((item) => item.id === n.parentId)! : undefined
  return { x: n.position.x + (parent?.position.x ?? 0), y: n.position.y + (parent?.position.y ?? 0), w: n.width!, h: n.height! }
}
const loopGraph = (edges: GraphEdge[] = []) => ({
  nodes: [node('execute', { stage: 'execute' }), node('loop', { kind: 'loop' }), node('loop/bug', { stage: 'bug', parent: 'loop' }), node('loop/watch', { kind: 'human', stage: 'monitor', parent: 'loop' }), node('loop/retest', { stage: 'retest', parent: 'loop' }), node('release', { stage: 'release' })],
  edges: [dep('execute', 'loop'), dep('loop/bug', 'loop/watch'), dep('loop/watch', 'loop/retest'), dep('loop', 'release'), ...edges],
})
const lane = (layout: ReturnType<typeof layoutRun>, stage: string) => box(layout, `__lane__/${stage}`)

describe('运行画布布局', () => {
  it('没写阶段的循环横跨步骤所在的几列，不再落进「其他」', () => {
    const layout = layoutRun(loopGraph(), stages, [], [])
    expect(layout.nodes.some((n) => n.id === '__lane__/__other')).toBe(false)
    for (const [id, stage] of [['loop/bug', 'bug'], ['loop/watch', 'monitor'], ['loop/retest', 'retest']] as const) {
      const n = box(layout, id)
      const l = lane(layout, stage)
      expect(n.x).toBeGreaterThanOrEqual(l.x)
      expect(n.x + n.w).toBeLessThanOrEqual(l.x + l.w)
    }
    const loop = box(layout, 'loop')
    expect(loop.x).toBeGreaterThan(lane(layout, 'execute').x + lane(layout, 'execute').w)
    expect(loop.x + loop.w).toBeLessThan(lane(layout, 'release').x)
    expect(layout.stageNodes.get('monitor')).toEqual(['loop/watch'])
    expect([layout.stageOf.get('loop'), layout.stageOf.get('loop/retest')]).toEqual(['bug', 'retest'])
  })

  it('横跨几列的循环避开这几列里先放下的步骤，后面的步骤排在它下面', () => {
    const graph = loopGraph([dep('prepare', 'loop'), dep('loop', 'cleanup')])
    graph.nodes.splice(1, 0, node('prepare', { stage: 'monitor' }), node('cleanup', { stage: 'bug' }))
    const layout = layoutRun(graph, stages, [], [])
    const [prepare, loop, cleanup] = ['prepare', 'loop', 'cleanup'].map((id) => box(layout, id)) as [ReturnType<typeof box>, ReturnType<typeof box>, ReturnType<typeof box>]
    expect(loop.y).toBeGreaterThanOrEqual(prepare.y + prepare.h)
    expect(cleanup.y).toBeGreaterThanOrEqual(loop.y + loop.h)
  })

  it('步骤之间有往回走的依赖时，循环收在第一列里排开', () => {
    const graph = loopGraph([dep('loop/retest', 'loop/again')])
    graph.nodes.push(node('loop/again', { stage: 'bug', parent: 'loop' }))
    const layout = layoutRun(graph, stages, [], [])
    const bug = lane(layout, 'bug')
    for (const id of ['loop/bug', 'loop/watch', 'loop/retest', 'loop/again']) expect(box(layout, id).x + box(layout, id).w).toBeLessThanOrEqual(bug.x + bug.w)
  })

  it('同一阶段的步骤自上而下排开；阶段写错又没有上下游的才进「其他」', () => {
    const layout = layoutRun({ nodes: [node('b', { stage: 'execute' }), node('a', { stage: 'execute' }), node('lost', { stage: 'typo' })], edges: [dep('a', 'b')] }, stages, [], [])
    expect(box(layout, 'b').y).toBeGreaterThan(box(layout, 'a').y)
    expect(layout.stageOf.get('lost')).toBe('__other')
  })
})
