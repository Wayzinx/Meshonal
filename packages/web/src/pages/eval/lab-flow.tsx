import { useEffect, useRef, useState } from 'react'
import { Background, BackgroundVariant, Controls, Handle, MarkerType, Position, ReactFlow, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { LabNode, LabNodeKind, LabWorkflow } from '@meshonal/core'
import { Braces, CheckCheck, FileInput, GitBranch, LayoutGrid, ListChecks, Plus, RotateCcw, Save, Scale, Trash2 } from 'lucide-react'
import { useAsync, useSource } from '../../api'
import { Dialog, SelectMenu, toast } from '../../components/ui'
import { fmtDate } from '../../lib/format'
import { addKinds, addNode, connectFlow, consumesText, deleteNode, flowProblem, layoutFlow, nodeInfo, scores, titles } from './lab-graph'

type FlowNode = Node<{ item: LabNode; count: number }, 'lab'>
function NodeTile({ data: { item, count } }: NodeProps<FlowNode>) {
  const Icon = item.kind === 'input' ? FileInput : item.kind === 'agent' ? GitBranch : item.kind === 'aggregate' ? CheckCheck
    : item.kind === 'judge' ? Scale : item.kind === 'extract' ? Braces : ListChecks
  return <div className="lab-tile">
    {item.kind !== 'input' && <Handle type="target" position={Position.Left} />}
    <strong><Icon size={15} />{titles[item.kind]}</strong>
    <span>{nodeInfo(item, count)}</span>
    {item.kind !== 'aggregate' && <Handle type="source" position={Position.Right} />}
  </div>
}
const types = { lab: NodeTile }
const hints: Partial<Record<LabNodeKind, string>> = {
  input: '绑定选择的任务节点、会话回复或自定义问题。', agent: '每个分支独立运行，共享相同的评测规则。',
  extract: 'result.items.0.name', equals: '完整预期值', includes: '必须包含的文本', excludes: '不能出现的文本',
  tool: '工具名，如 read_file', forbid: '工具名，如 write_file', judge: '写明标准与判断证据，例如答案必须说明时间范围和依据',
  aggregate: '所有规则通过才算通过。分数按权重加权，有证据缺口时不计总分。',
}

export function LabFlow({ flow, setFlow, onRun, onPick }: {
  flow: LabWorkflow; setFlow: (flow: LabWorkflow) => void; onRun?: () => void; onPick: () => void
}) {
  const [selected, select] = useState<string>()
  const [edge, pickEdge] = useState<string>()
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [dialog, openDialog] = useState(false)
  const [undo, setUndo] = useState<LabWorkflow[]>([])
  const canvas = useRef<ReactFlowInstance<FlowNode> | null>(null)
  const graph = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = graph.current
    if (!el) return
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { void canvas.current?.fitView({ padding: 0.13, maxZoom: 1.1 }) })
    })
    observer.observe(el)
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [])
  // ux-audit: ok 历史流程是可选下拉项，空列表禁用按钮，仍可编辑和保存新流程。
  const templates = useAsync(ds => ds.labTemplates(), [])
  const ds = useSource()
  const chosen = flow.nodes.find(n => n.id === selected)
  const count = flow.nodes.filter(scores).length
  const problem = flowProblem(flow)
  const lines = flow.edges.map(e => ({ ...e, id: e.source + ':' + e.target, markerEnd: { type: MarkerType.ArrowClosed },
    selected: edge === e.source + ':' + e.target, className: [e.source, e.target].includes(selected || '') ? 'lab-linked' : '' }))
  const nodes: FlowNode[] = flow.nodes.map(item => ({
    id: item.id, type: 'lab', data: { item, count }, position: { x: item.x, y: item.y }, selected: item.id === selected,
    ariaLabel: titles[item.kind] + '，' + nodeInfo(item, count),
  }))
  const focus = (id?: string) => { select(id); pickEdge(undefined) }
  const fit = () => requestAnimationFrame(() => requestAnimationFrame(() => { void canvas.current?.fitView({ padding: 0.13, maxZoom: 1.1 }) }))
  const update = (next: LabWorkflow, layout = false) => {
    setUndo(last => [...last.slice(-24), flow])
    setFlow(next)
    if (layout) fit()
  }
  const connect = (source: string, target: string) => {
    const next = connectFlow(flow, source, target)
    if (!next) return toast('不支持这条连线', { body: '字段提取只能接文本规则或裁判。工具和用量规则直接读取执行结果。', tone: 'failed' })
    update(next)
    focus(target)
  }
  const patch = (values: Partial<LabNode>) => setFlow({ ...flow, nodes: flow.nodes.map(n => n === chosen ? { ...n, ...values } : n) })
  const add = (kind: LabNodeKind) => {
    const id = 'rule-' + crypto.getRandomValues(new Uint32Array(2)).join('-')
    update(addNode(flow, kind, id, chosen), true)
    focus(id)
  }
  const save = async () => {
    setSaving(true)
    try {
      await ds.saveLabTemplate(name, flow)
      openDialog(false)
      templates.reload()
      toast('已保存评分流程', { tone: 'success' })
    } catch (e) { toast('保存失败', { tone: 'failed', body: (e as Error).message }) }
    finally { setSaving(false) }
  }
  return <section className="lab-surface lab-flow">
    <div className="lab-row lab-flow-tools">
      <SelectMenu ariaLabel="添加节点" value={undefined} placeholder="添加节点" onChange={add}
        disabled={flow.nodes.length >= 24} options={addKinds.map(k => ({ value: k, icon: Plus, label: titles[k], disabled: k === 'judge' && flow.nodes.some(n => n.kind === 'judge') }))} />
      <button className="btn" onClick={() => update(layoutFlow(flow), true)}><LayoutGrid />自动排版</button>
      <button className="btn btn-ghost" disabled={!undo.length} onClick={() => { setFlow(undo.at(-1)!); setUndo(undo.slice(0, -1)); focus(); fit() }}><RotateCcw />撤销</button>
      <div className="lab-push lab-row">
        <SelectMenu ariaLabel="载入流程" placeholder={templates.error ? '读取失败' : templates.data?.length === 0 ? '暂无已存流程' : '我的流程'} value={undefined}
          options={(templates.data ?? []).map(t => ({ value: t.id, label: t.name, description: fmtDate(t.savedAt) }))}
          disabled={!templates.data?.length} onChange={id => { update(templates.data!.find(t => t.id === id)!.workflow, true); focus() }} />
        {templates.error && <button className="btn" onClick={templates.reload}>重试</button>}
        <button className="btn" onClick={() => openDialog(true)} disabled={!!problem}><Save />保存流程</button>
      </div>
    </div>
    <div className="lab-graph" ref={graph}>
      <ReactFlow<FlowNode> nodeTypes={types} nodes={nodes} edges={lines} fitView fitViewOptions={{ padding: 0.13, maxZoom: 1.1 }}
        minZoom={0.24} maxZoom={1.8} deleteKeyCode={null} onInit={instance => { canvas.current = instance }}
        onNodeClick={(_, n) => focus(n.id)} onPaneClick={() => focus()} onEdgeClick={(_, e) => { select(undefined); pickEdge(e.id) }}
        onConnect={({ source, target }) => connect(source, target)}
        onNodeDragStart={(_, n) => { focus(n.id); setUndo(last => [...last.slice(-24), flow]) }}
        onNodesChange={changes => {
          const positions = new Map(changes.flatMap(c => c.type === 'position' && c.position ? [[c.id, c.position] as const] : []))
          if (positions.size) setFlow({ ...flow, nodes: flow.nodes.map(n => ({ ...n, ...positions.get(n.id) })) })
        }}
        onNodeDoubleClick={(_, n) => focus(n.id)}
        proOptions={{ hideAttribution: true }} panOnScroll={false} zoomOnScroll={false} preventScrolling={false}>
        <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="var(--border-strong)" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
    <div className="lab-flow-config lab-stack">
      <div className="lab-row">
        <SelectMenu ariaLabel="选择评分节点" value={selected} placeholder="选择节点" onChange={focus}
          options={flow.nodes.map(n => ({ value: n.id, label: titles[n.kind], description: nodeInfo(n, count) }))} />
        {edge && <button className="btn btn-sm" onClick={() => {
          update({ nodes: flow.nodes, edges: flow.edges.filter(e => e.source + ':' + e.target !== edge) })
          focus()
        }}><Trash2 />删除连线</button>}
        {chosen && addKinds.includes(chosen.kind) && <button className="btn btn-ghost" onClick={() => { update(deleteNode(flow, chosen.id), true); focus() }}><Trash2 />移除节点</button>}
        {!chosen && !edge && <span className="faint">拖动节点可排版，从右侧圆点连到下游。点击节点编辑规则。</span>}
        {chosen && !addKinds.includes(chosen.kind) && <span className="faint">{hints[chosen.kind]}</span>}
        {chosen?.kind === 'input' || !onRun
          ? <button className="btn lab-push" onClick={onPick}><FileInput />选择输入</button>
          : <button className="btn lab-push" onClick={onRun}><GitBranch />分支设置</button>}
      </div>
      {chosen && addKinds.includes(chosen.kind) && <div className="lab-row lab-fields">
        {consumesText(chosen.kind) && <label>读取内容<SelectMenu ariaLabel="评分输入" value={flow.edges.find(e => e.target === chosen.id)?.source}
          options={flow.nodes.filter(n => n.kind === 'agent' || n.kind === 'extract').map(n => ({ value: n.id, label: n.kind === 'agent' ? '完整回答' : n.value || '待填写字段' }))}
          onChange={id => connect(id, chosen.id)} /></label>}
        {chosen.kind !== 'tokens' && <label className="lab-grow">{chosen.kind === 'extract' ? '字段路径' : chosen.kind === 'judge' ? '裁判标准' : '规则内容'}
          {chosen.kind === 'judge'
            ? <textarea className="textarea" rows={2} value={chosen.value || ''} placeholder={hints[chosen.kind]} onChange={e => patch({ value: e.target.value })} />
            : <input className="input" value={chosen.value || ''} placeholder={hints[chosen.kind]} onChange={e => patch({ value: e.target.value })} />}
        </label>}
        {chosen.limit !== undefined && <label>{chosen.kind === 'judge' ? '通过分数' : 'Token 上限'}
          <input className="input num" type="number" min={0} max={chosen.kind === 'judge' ? 100 : 10000000} value={chosen.limit} onChange={e => patch({ limit: Number(e.target.value) })} /></label>}
        {scores(chosen) && <label>权重<input className="input num" type="number" min={1} max={100} value={chosen.weight ?? 1} onChange={e => patch({ weight: Number(e.target.value) })} /></label>}
      </div>}
      <div className={problem ? 'lab-warn' : 'faint'}>{problem || (count ? '全部规则通过才算通过。总分按权重计算。' : '当前仅对比输出。添加评分节点后可比较分数。')}</div>
    </div>
    <Dialog open={dialog} title="保存评分流程" description="保存节点、规则与连线，不保存会话正文。" onClose={() => openDialog(false)}
      footer={<><button className="btn" onClick={() => openDialog(false)}>取消</button><button className="btn btn-primary" disabled={saving || !name.trim()} onClick={() => void save()}>保存</button></>}>
      <label>流程名称<input className="input" maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="例如 SQL 输出核对" /></label>
    </Dialog>
  </section>
}
