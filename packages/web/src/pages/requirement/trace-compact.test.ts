import { describe, expect, it } from 'vitest'
import type { TraceGraph } from '@meshonal/core'
import { causalSubgraph, compactTraceGraph, matchTraceQuery } from './trace-compact'

function denseFixture(): TraceGraph {
  const nodes: TraceGraph['nodes'] = [
    { id: 'REQ-1', type: 'requirement', label: '需求一' },
    { id: 'run-node:run-1:prepare', type: 'run-node', label: 'run-1 / prepare' },
    { id: 'run-node:run-1:scope', type: 'run-node', label: 'run-1 / scope' },
    { id: 'run-node:run-2:scope', type: 'run-node', label: 'run-2 / scope' },
    { id: 'run-node:run-1:execute', type: 'run-node', label: 'run-1 / execute' },
    { id: 'artifact:REQ-1:test-plan%2Fplan.md@1', type: 'artifact', label: 'test-plan/plan.md · v1', ref: { workspace: 'REQ-1', path: 'test-plan/plan.md', version: 1 } },
    { id: 'artifact:REQ-1:test-plan%2Fplan.md@2', type: 'artifact', label: 'test-plan/plan.md · v2', ref: { workspace: 'REQ-1', path: 'test-plan/plan.md', version: 2 } },
    { id: 'artifact:REQ-1:reports%2Fverdict.json@1', type: 'verdict', label: 'reports/verdict.json · v1', ref: { workspace: 'REQ-1', path: 'reports/verdict.json', version: 1 } },
    { id: 'TC-1', type: 'case', label: 'TC-1', status: 'passed' },
    { id: 'AC-1', type: 'ac', label: 'AC-1 主链路通过' },
  ]
  const edges: TraceGraph['edges'] = [
    { from: 'REQ-1', to: 'AC-1', rel: 'derives' },
    { from: 'TC-1', to: 'AC-1', rel: 'covers' },
    { from: 'run-node:run-1:scope', to: 'artifact:REQ-1:test-plan%2Fplan.md@1', rel: 'produced' },
    { from: 'run-node:run-2:scope', to: 'artifact:REQ-1:test-plan%2Fplan.md@2', rel: 'produced' },
    { from: 'run-node:run-1:execute', to: 'artifact:REQ-1:reports%2Fverdict.json@1', rel: 'produced' },
    { from: 'artifact:REQ-1:reports%2Fverdict.json@1', to: 'TC-1', rel: 'judged' },
  ]

  // 40 个批量输入物料 -> 均连接 plan.md@2 且直连 15 个 evidence 文件（形成 600+ 条笛卡尔网格边）
  const inputIds: string[] = []
  for (let i = 0; i < 40; i++) {
    const path = `inputs/source-materials/doc-${i}.md`
    const id = `artifact:REQ-1:${encodeURIComponent(path)}@1`
    inputIds.push(id)
    nodes.push({ id, type: 'artifact', label: `${path} · v1`, ref: { workspace: 'REQ-1', path, version: 1 } })
    edges.push({ from: 'run-node:run-1:prepare', to: id, rel: 'produced' })
    edges.push({ from: id, to: 'artifact:REQ-1:test-plan%2Fplan.md@2', rel: 'derives' })
  }

  for (let j = 0; j < 15; j++) {
    const path = `evidence/service-side/item-${j}.json`
    const id = `artifact:REQ-1:${encodeURIComponent(path)}@1`
    nodes.push({ id, type: 'evidence', label: `${path} · v1`, ref: { workspace: 'REQ-1', path, version: 1 } })
    edges.push({ from: 'run-node:run-1:execute', to: id, rel: 'produced' })
    edges.push({ from: 'artifact:REQ-1:test-plan%2Fplan.md@2', to: id, rel: 'derives' })
    edges.push({ from: id, to: 'TC-1', rel: 'verifies' })
    for (const inp of inputIds) {
      edges.push({ from: inp, to: id, rel: 'derives' })
    }
  }
  return { nodes, edges }
}

describe('compactTraceGraph', () => {
  it('折叠版本与批量目录、经 run-node 沙漏重路由并约简冗余传递边', () => {
    const raw = denseFixture()
    expect(raw.nodes.length).toBe(65)
    expect(raw.edges.length).toBeGreaterThan(700)

    const result = compactTraceGraph(raw)
    expect(result.nodes.length).toBeLessThanOrEqual(11)
    expect(result.edges.length).toBeLessThanOrEqual(14)
    expect(result.stats.foldedVersions).toBe(1)
    expect(result.stats.bundledFiles).toBe(55)
    expect(result.stats.reducedEdges).toBeGreaterThan(680)

    // plan.md 合并了 v1/v2，scope 合并了 run-1/run-2
    const plan = result.nodes.find((n) => n.ref?.path === 'test-plan/plan.md')
    expect(plan?.versions).toEqual([1, 2])
    const scope = result.nodes.find((n) => n.id === 'step:scope')
    expect(scope?.runs).toHaveLength(2)

    // 40 个 inputs/source-materials 折叠为 1 个目录包，并能跨包命中内部文件名
    const inputBundle = result.nodes.find((n) => n.groupDir === 'inputs/source-materials')
    expect(inputBundle?.isGroup).toBe(true)
    expect(inputBundle?.memberCount).toBe(40)
    const hits = matchTraceQuery(result.nodes, 'doc-17')
    expect(hits.get(inputBundle!.id)).toBe(1)

    // inputs/source-materials 到 execute 的冗余跳过边被传递约简掉（经 scope -> plan.md -> execute 可达）
    expect(result.edges.some((e) => e.from === inputBundle!.id && e.to === 'step:execute')).toBe(false)
    expect(result.edges.some((e) => e.from === inputBundle!.id && e.to === 'step:scope')).toBe(true)
    expect(result.edges.some((e) => e.from === plan!.id && e.to === 'step:execute')).toBe(true)

    // 因果子图能从 verdict 沿主链路完整回溯到 inputs 与 prepare
    const verdictNode = result.nodes.find((n) => n.type === 'verdict')!
    const sub = causalSubgraph(result.edges, verdictNode.id)
    expect(sub.nodes.has('step:execute')).toBe(true)
    expect(sub.nodes.has(plan!.id)).toBe(true)
    expect(sub.nodes.has(inputBundle!.id)).toBe(true)
  })

  it('支持验证链模式与隐藏输入物料过滤，且目录内的单个判决文件不会被错误吞并', () => {
    const raw = denseFixture()
    // 在 research/classic 下塞入 5 个普通文件 + 1 个 verdict 文件
    for (let i = 0; i < 5; i++) {
      const path = `research/classic/note-${i}.md`
      raw.nodes.push({ id: `n-${i}`, type: 'artifact', label: `${path} · v1`, ref: { workspace: 'REQ-1', path, version: 1 } })
    }
    raw.nodes.push({
      id: 'v-one',
      type: 'verdict',
      label: 'research/classic/audit.json · v1',
      ref: { workspace: 'REQ-1', path: 'research/classic/audit.json', version: 1 },
    })

    const lineage = compactTraceGraph(raw, { hideInputs: true })
    expect(lineage.nodes.some((n) => n.groupDir === 'inputs/source-materials')).toBe(false)
    const researchGroup = lineage.nodes.find((n) => n.groupDir === 'research/classic')
    expect(researchGroup?.type).toBe('artifact')
    expect(researchGroup?.memberCount).toBe(5)
    expect(lineage.nodes.some((n) => n.ref?.path === 'research/classic/audit.json' && n.type === 'verdict')).toBe(true)

    const verify = compactTraceGraph(raw, { mode: 'verify' })
    expect(verify.nodes.every((n) => n.type !== 'run-node' && !n.isInput)).toBe(true)
    expect(verify.nodes.some((n) => n.type === 'ac')).toBe(true)
    expect(verify.nodes.some((n) => n.type === 'case')).toBe(true)
    expect(verify.nodes.some((n) => n.type === 'verdict')).toBe(true)
  })
})
