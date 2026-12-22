import { useState } from 'react'
import type { LabWorkflow, ReplayStep } from '@meshonal/core'
import { Pencil, Plus, Settings2 } from 'lucide-react'
import { Dialog, SelectMenu } from '../../components/ui'
import { applyQuickRule, matchesRule, quickRule, ruleNames, type Goals, type NodeReading, type OutputRule } from './task-metrics'
import { scores, titles } from './lab-graph'

const empty: OutputRule = { kind: 'includes', value: '' }
function RuleInput({ rule, change }: { rule: OutputRule; change: (rule: OutputRule) => void }) {
  return <div className="em-rule">
    <SelectMenu ariaLabel="匹配方式" value={rule.kind}
      options={(Object.keys(ruleNames) as OutputRule['kind'][]).map(value => ({ value, label: ruleNames[value] }))}
      onChange={kind => change({ ...rule, kind })} />
    <input className="input" aria-label="预期内容" value={rule.value} placeholder="例如，DISTINCT user_id" maxLength={500}
      onChange={e => change({ ...rule, value: e.target.value })} />
  </div>
}

const bounds = [
  ['errors', '工具失败上限（次）', '0', '1'],
  ['seconds', '耗时上限（秒）', '沿用任务预算', 'any'],
  ['tokens', 'Token 上限', '沿用任务预算', '1'],
  ['dollars', '成本上限（美元）', '沿用任务预算', 'any'],
] as const

export function GoalForm({ goals, nodes, save, close }: {
  goals: Goals; nodes: NodeReading[]; save: (goals: Goals) => void; close: () => void
}) {
  const [values, change] = useState(goals)
  const [rule, setRule] = useState<OutputRule>(goals.output ?? empty)
  const candidates = nodes.filter(n => n.calls.length || n.node.role || n.node.kind === 'agent')
  const [nodeId, setNode] = useState(goals.output?.nodeId ?? candidates.filter(n => n.answer).at(-1)?.node.id ?? candidates[0]?.node.id)
  const node = candidates.find(n => n.node.id === nodeId)
  function submit() {
    save({ ...values, output: rule.value.trim() && nodeId ? { ...rule, nodeId } : undefined })
    close()
  }
  return <Dialog title="设置任务指标" open onClose={close} description="用相同目标核对本次和对照任务。设置只保存在本机浏览器，按账号、空间和任务区分。"
    footer={<><button className="btn btn-ghost" onClick={() => { save({}); close() }}>恢复默认</button>
      <button className="btn" onClick={close}>取消</button>
      <button className="btn btn-primary" type="submit" form="em-goals" disabled={!!rule.value.trim() && !node}>应用指标</button></>}>
    <form id="em-goals" className="lab-stack em-form" onSubmit={e => { e.preventDefault(); submit() }}>
      <div className="lab-stack em-field">
        <strong>业务预期</strong>
        <SelectMenu ariaLabel="检查输出节点" value={node?.node.id} fullWidth disabled={!candidates.length} placeholder="请选择有模型输出的节点"
          onChange={setNode} options={candidates.map(n => ({ value: n.node.id, label: n.node.title, description: n.node.id }))} />
        <RuleInput rule={rule} change={setRule} />
        <p>{!rule.value.trim() ? '留空时不判断回答质量。只填写短文本，勿填凭据。' : !node?.answer || node.node.status !== 'succeeded' ? '此节点暂无可核对的最终回复。'
          : matchesRule(rule, node.answer.text) ? '本次最终回复符合预期。' : '本次最终回复不符合预期。'} 在这个节点回放时也会使用该规则。</p>
      </div>
      <div className="lab-grid">
        {bounds.map(([id, name, placeholder, step]) => <label key={id}>{name}
          <input className="input" type="number" min="0" max={Number.MAX_SAFE_INTEGER} step={step} value={values[id] ?? ''} placeholder={placeholder}
            onChange={e => change({ ...values, [id]: e.target.value ? Number(e.target.value) : undefined })} /></label>)}
      </div>
      <p>这些上限仅用于评测，不会修改实际执行预算。未设置预算的项目只记录数据。</p>
    </form>
  </Dialog>
}

export function QuickExpectation({ flow, update, step, advanced }: {
  flow: LabWorkflow; update: (next: LabWorkflow) => void; step?: ReplayStep; advanced: () => void
}) {
  const current = quickRule(flow)
  const [draft, edit] = useState<OutputRule>()
  const rules = flow.nodes.filter(scores)
  const text = step?.output?.content
  const present = current && text && !step?.output?.toolCalls?.length && !step?.error ? matchesRule(current, text) : undefined
  const conflict = !current && flow.nodes.some(n => n.id === 'quick-expectation')
  return <div className="em-expected">
    <div className="lab-row">
      <strong>{rules.length ? '评分指标 · ' + rules.length : '还没有评分指标'}</strong>
      {present !== undefined && <span className={present ? 'lab-pass' : 'lab-fail'}>{present ? '原回复符合预期' : '原回复不符合预期'}</span>}
      {!draft && !conflict && <button className="btn btn-sm" onClick={() => edit(current ?? empty)}>{current ? <Pencil /> : <Plus />}{current ? '编辑预期' : '设置回答预期'}</button>}
      <button className="btn btn-ghost btn-sm" onClick={advanced}><Settings2 />评分工作流</button>
    </div>
    {draft ? <div className="lab-stack em-field">
      <RuleInput rule={draft} change={edit} />
      <div className="lab-row">
        <button className="btn btn-primary btn-sm" disabled={!draft.value.trim()} onClick={() => { update(applyQuickRule(flow, draft)); edit(undefined) }}>应用规则</button>
        <button className="btn btn-sm" onClick={() => edit(undefined)}>取消</button>
        {current && <button className="btn btn-sm btn-ghost" onClick={() => { update(applyQuickRule(flow)); edit(undefined) }}>移除预期</button>}
      </div>
    </div> : rules.length ? rules.map(n => <div className="em-rule-read" key={n.id}>{titles[n.kind]} <b>{n.kind === 'tokens' ? '≤ ' + n.limit : n.value || '待配置'}</b>
      {n.kind === 'judge' && ' · ≥ ' + n.limit + ' 分'}</div>)
      : <p>设置预期后可自动判分。也可以直接重跑，人工对比回答和用量。</p>}
  </div>
}
