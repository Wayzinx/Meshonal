import type { LabAgent, LabOptions, LabPlan, LabSource, ReplayStep } from '@meshonal/core'
import { GitBranch, Minus, Plus } from 'lucide-react'
import { EmptyState, ErrorState, Segmented, SelectMenu, SkeletonRows, Switch } from '../../components/ui'
import type { AsyncState } from '../../api'
import { InputList } from './lab-trace'
import { agentKey, levelName } from './lab-model'
import { flowProblem, scores } from './lab-graph'

function ChooseAgent({ value, label, change, options, judge }: {
  value?: LabAgent; label: string; change: (a: LabAgent) => void; options: LabOptions; judge?: boolean
}) {
  const targets = options.targets.filter(t => !judge || !t.simulated)
  const active = targets.find(t => value && agentKey(t) === agentKey(value))
  return <div className="lab-agent">
    <label>{label}</label>
    <SelectMenu ariaLabel={label} fullWidth value={active && agentKey(active)} placeholder="选择执行器和模型"
      options={targets.map(t => ({ value: agentKey(t), label: t.label, description: [t.simulated ? '模拟' : t.native ? '原始消息格式' : '只读执行器', t.provider, t.modelId].filter(Boolean).join(' · ') }))}
      onChange={id => {
        const t = targets.find(t => agentKey(t) === id)!
        change({ harness: t.harness, model: t.model, profile: value?.profile })
      }} />
    {!judge && !!options.profiles.length && value && <SelectMenu ariaLabel={label + ' 角色'} fullWidth value={value.profile ?? ''}
      options={[{ value: '', label: '沿用原始指令' }, ...options.profiles.map(p => ({ value: p.id, label: '追加 ' + p.title, description: p.id }))]}
      onChange={id => change({ ...value, profile: id || undefined })} />}
    {value?.profile && <details className="lab-details"><summary>将追加的角色指令</summary>
      <pre>{options.profiles.find(p => p.id === value.profile)?.instructions || '当前没有指令'}</pre>
    </details>}
    {value && !active && <small className="lab-warn">历史配置不可用，请重新选择</small>}
  </div>
}

export const changed = (plan: LabPlan) => !!(plan.edits.length || plan.instruction?.trim() || plan.excludedTools?.length)
export const trialCount = (plan: LabPlan) => (changed(plan) ? 2 : 1) * plan.agents.length * plan.repeats
export function planProblem(plan: LabPlan, options?: LabOptions) {
  if (!plan.agents.length || !options) return '请选择可用的 Agent'
  for (const a of plan.agents) if (!options.targets.some(t => agentKey(t) === agentKey(a))) return '请重新选择已配置的执行器'
  const [a, b] = plan.agents
  if (b && agentKey(a!) === agentKey(b) && a!.profile === b.profile) return '请给 B 选择不同的执行器、模型或角色指令'
  if (plan.excludedTools?.length && plan.agents.some(a => !options.targets.find(t => agentKey(a) === agentKey(t))?.native)) return '外部执行器不能移除内部工具，请还原工具清单或更换原生模型'
  if (plan.workflow.nodes.some(n => n.kind === 'judge') && !plan.judge) return '请选择独立的评分模型'
  return flowProblem(plan.workflow)
}

export function LabFork({ source, step, options, plan, patch, expectation }: {
  source: LabSource; step: ReplayStep; options: AsyncState<LabOptions>; plan: LabPlan
  patch: (patch: Partial<LabPlan>) => void; expectation: React.ReactNode
}) {
  const [a, b] = plan.agents
  const agent = (index: number, updated: LabAgent) => {
    const agents = [...plan.agents]
    agents[index] = updated
    patch({ agents })
  }
  const targets = options.data?.targets.filter(t => plan.agents.some(a => agentKey(a) === agentKey(t))) ?? []
  const comparable = targets.every(t => t.native)
  const count = plan.workflow.nodes.filter(scores).length
  const tools = step.tools && source.context.parts[step.tools]
  const excluded = plan.excludedTools ?? []
  const judge = plan.workflow.nodes.some(n => n.kind === 'judge')
  const problem = planProblem(plan, options.data)
  return <div className="lab-surface lab-fork">
    <section className="lab-stack">
      <div className="lab-row">
        <h2>分支上下文</h2><span className="faint">{levelName[step.level]} · 第 {step.round} 轮</span>
        {changed(plan) && <button className="btn btn-ghost lab-push" onClick={() => patch({ edits: [], instruction: '', excludedTools: [] })}>还原全部</button>}
      </div>
      <label className="lab-field">追加系统指令
        <textarea className="textarea" rows={3} value={plan.instruction ?? ''} onChange={e => patch({ instruction: e.target.value })}
          placeholder="例如，只使用已核对的工具回执，缺少证据时指出缺失的字段。" />
      </label>
      <InputList key={step.id} context={source.context} step={step} edits={plan.edits} setEdits={edits => patch({ edits })} />
      {tools && tools.kind === 'tools' && tools.value.length > 0 && <details className="lab-details">
        <summary>分支工具清单 · 保留 {tools.value.length - excluded.length}/{tools.value.length}</summary>
        <p>关闭后，修改分支将不再向模型发送该工具的定义。历史回执仍保留在消息中。</p>
        {tools.value.map(t => <div key={t.name} className="lab-choice">
          <span><code>{t.name}</code><small>{t.description}</small></span>
          <Switch label={'提供 ' + t.name} on={!excluded.includes(t.name)}
            onChange={on => patch({ excludedTools: on ? excluded.filter(s => s !== t.name) : [...excluded, t.name] })} />
        </div>)}
      </details>}
      <span className="faint">展开消息可直接修改或移除。原始输入始终保留。工具调用和回执需要成组保留。</span>
    </section>
    <section className="lab-stack">
      <div className="lab-row">
        <h2>对比设置</h2>
        {a && <button className="btn btn-sm lab-push" onClick={() => {
          if (b) return patch({ agents: [a] })
          const target = options.data?.targets.find(t => !t.simulated && agentKey(t) !== agentKey(a))
            ?? options.data?.targets.find(t => agentKey(t) !== agentKey(a))
          agent(1, target ? { harness: target.harness, model: target.model } : { ...a })
        }}>{b ? <><Minus />移除 B</> : <><Plus />对比 Agent B</>}</button>}
      </div>
      {options.error ? <ErrorState compact error={options.error} onRetry={options.reload} /> : !options.data ? <SkeletonRows rows={2} /> :
        !options.data.targets.length ? <EmptyState compact title="没有可用执行器" body="请检查空间的模型和执行器配置。" stewardAsk="帮我检查空间模型和执行器的配置" /> : <>
          <ChooseAgent label="Agent A" value={a} change={v => agent(0, v)} options={options.data} />
          {b && <ChooseAgent label="Agent B" value={b} change={v => agent(1, v)} options={options.data} />}
          {judge && <ChooseAgent label="独立裁判" judge value={plan.judge} change={v => patch({ judge: v })} options={options.data} />}
        </>}
      <div className="lab-stack lab-settings">
        <div className="lab-row"><strong>回放方式</strong>
          <Segmented size="sm" ariaLabel="回放方式" value={plan.mode} onChange={mode => patch({ mode })}
            options={[{ value: 'single', label: '单步' }, { value: 'continue', label: '续跑' }]} /></div>
        <p className="faint">{plan.mode === 'single' ? '原生模型只生成下一条回复或工具调用。' : '原生模型仅复用相同工具回执，最多续跑 12 轮。新工具调用会暂停评分。'}</p>
        {!comparable && <p className="lab-warn">外部执行器以对话文本新开一次只读调用。无法控制其内部轮数，也不恢复设备会话。</p>}
        {targets.some(t => t.simulated) && <p className="lab-warn">包含模拟执行器，结果只供调试。</p>}
        <div className="lab-row"><strong>每组重复</strong>
          <Segmented size="sm" ariaLabel="重复次数" value={String(plan.repeats)} onChange={v => patch({ repeats: Number(v) })}
            options={['1', '2', '3', '4', '5'].map(value => ({ value, label: value }))} /></div>
        {expectation}
      </div>
      <div className="lab-stack lab-settings">
        <strong><GitBranch size={14} /> {plan.agents.length} 个 Agent × {changed(plan) ? '原始与修改' : '原始输入'} × {plan.repeats} 次</strong>
        <span>{count ? '按同一评分流程评估各组。' : '尚未添加规则，仅并排比较输出。'}{!changed(plan) && !b && '修改输入或添加 Agent B 可生成对照。'}</span>
        {problem && <p className="lab-warn">{problem}</p>}
      </div>
    </section>
  </div>
}
