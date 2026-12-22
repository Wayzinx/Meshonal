import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { LabEdit, LabSource, ReplayContext, ReplayStep } from '@meshonal/core'
import { ChevronLeft, ChevronRight, GitBranch, Pause, Play, RotateCcw, Search, TriangleAlert } from 'lucide-react'
import { Segmented } from '../../components/ui'
import { fmtDateTime, fmtDuration, fmtTime, fmtTokens, totalTokens } from '../../lib/format'
import { extraIndices, firstSignal, inputKeys, levelName, roleName, tokenSum } from './lab-model'

function Stage({ step, selected, position, onSelect }: { step: ReplayStep; selected: boolean; position: number; onSelect: () => void }) {
  const element = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const el = element.current
    const list = el?.parentElement
    if (selected && el && list && (el.offsetTop < list.scrollTop || el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight)) list.scrollTop = el.offsetTop
  }, [selected])
  const issue = firstSignal([step])
  return <button ref={element} className="lab-stage pressable" aria-current={selected ? 'step' : undefined} onClick={onSelect}>
    <span className="lab-step-no mono">{String(position + 1).padStart(2, '0')}</span>
    <span className="lab-stage-copy">
      <strong>{step.output?.toolCalls?.map(c => c.name).join(' · ') || (step.error ? '请求失败' : step.output ? '生成回复' : levelName[step.level])}</strong>
      <span>{step.at && <time className="mono" dateTime={step.at} title={fmtDateTime(step.at)}>{fmtTime(step.at)}</time>} {step.role || step.harness} · 第 {step.round} 轮</span>
      {issue ? <small className="lab-fail"><TriangleAlert size={12} />{step.signals?.find(s => s.label !== '上下文压缩')?.label ?? '调用异常'}</small>
        : step.signals?.[0] && <small>{step.signals[0].label}</small>}
    </span>
  </button>
}

function InputMeter({ context, step }: { context: ReplayContext; step: ReplayStep }) {
  const counts = new Map<string, number>()
  for (const key of inputKeys(step)) {
    const part = context.parts[key]
    if (!part) continue
    const label = part.kind === 'message' ? roleName[part.value.role] : part.kind === 'tools' ? '工具定义' : '结构约束'
    counts.set(label, (counts.get(label) ?? 0) + part.tokens)
  }
  const groups = [...counts.entries()].map(([label, count], index) => ({ label, count, style: { '--lab-ink': 'var(--c-' + (index + 1) + ')', flexGrow: count } as CSSProperties }))
  return <div className="lab-meter">
    <div className="lab-token-line" aria-hidden>{groups.map(g => <i key={g.label} style={g.style} />)}</div>
    <div className="lab-token-key">{groups.map(g => <span key={g.label} style={g.style}>{g.label} <b className="mono">{fmtTokens(g.count)}</b></span>)}</div>
  </div>
}

function valueOf(context: ReplayContext, key: string) {
  const part = context.parts[key]
  if (!part) return ''
  return part.kind === 'message' ? [part.value.content, part.value.toolCalls && JSON.stringify(part.value.toolCalls, null, 2)].filter(Boolean).join('\n') : JSON.stringify(part.value, null, 2)
}

export function InputList({ context, step, edits, setEdits, previous }: {
  context: ReplayContext; step: ReplayStep; previous?: ReplayStep; edits?: LabEdit[]; setEdits?: (edits: LabEdit[]) => void
}) {
  const [filter, setFilter] = useState('')
  const [view, setView] = useState<'all' | 'diff'>('all')
  const keys = inputKeys(step)
  const last = previous && inputKeys(previous)
  const added = last && extraIndices(keys, last)
  const removed = last && extraIndices(last, keys)
  const fields = keys.map((id, index) => ({ id, index, change: added?.has(index) ? '新增' : '' }))
  if (view === 'diff' && last) removed?.forEach(i => fields.push({ id: last[i]!, index: -1 - i, change: '移除' }))
  const rows = fields.filter(r => (view === 'all' || r.change) && (!filter || valueOf(context, r.id).toLowerCase().includes(filter.toLowerCase())))
  function change(index: number, content?: string | null) {
    const next = edits!.filter(e => e.index !== index)
    const part = context.parts[keys[index]!]!
    if (content !== undefined && part.kind === 'message' && content !== part.value.content) next.push({ index, content })
    setEdits!(next.sort((a, b) => a.index - b.index))
  }
  return <div className="lab-stack lab-inputs">
    <div className="lab-row">
      <strong>{step.messages.length} 条消息</strong>
      {previous && <Segmented size="sm" value={view} ariaLabel="显示上下文" onChange={setView} options={[
        { value: 'all', label: '全部' }, { value: 'diff', label: '较上一步 +' + added!.size + ' −' + removed!.size },
      ]} />}
      <label className="lab-search lab-push"><Search size={14} /><input aria-label="搜索上下文" placeholder="搜索内容" value={filter} onChange={e => setFilter(e.target.value)} /></label>
    </div>
    <div className="lab-lines">
      {!rows.length && <p className="faint">{filter ? '没有匹配的内容' : '与上一步内容相同'}</p>}
      {rows.map(({ id, index, change: diff }) => {
        const part = context.parts[id]
        if (!part) return null
        const msg = part.kind === 'message' ? part.value : undefined
        const label = msg ? roleName[msg.role] : part.kind === 'tools' ? '工具定义 · ' + part.value.length : '结构约束'
        const content = valueOf(context, id)
        const edit = edits?.find(e => e.index === index)
        const editable = !!(msg && edits)
        const removed = edit?.content === null
        return <details className="lab-line" key={index + ':' + id} open={!!edit || !!filter || view === 'diff' || index === step.messages.length - 1 || undefined}>
          <summary>
            <b>{label}</b>
            {diff && <span className={diff === '新增' ? 'lab-pass' : 'lab-fail'}>{diff}</span>}
            {edit && <span className="lab-warn">{removed ? '将移除' : '已修改'}</span>}
            <span className="lab-excerpt">{msg?.toolCallId || content.slice(0, 90) || '空消息'}</span>
            <small className="mono">{fmtTokens(part.tokens)}</small>
          </summary>
          {editable ? <div className="lab-edit">
            {edit && <details><summary>原始内容</summary><pre>{msg!.content}</pre></details>}
            {!removed && <textarea className="textarea" rows={Math.min(14, Math.max(3, Math.ceil((edit?.content ?? msg!.content).length / 62)))} aria-label={label + ' ' + (index + 1)}
              value={edit?.content ?? msg!.content} onChange={e => change(index, e.target.value)} />}
            {msg!.toolCalls && <pre>{JSON.stringify(msg!.toolCalls, null, 2)}</pre>}
            <div className="lab-row">
              {edit && <button className="btn btn-sm" onClick={() => change(index)}><RotateCcw />还原</button>}
              {!removed && <button className="btn btn-sm btn-ghost" onClick={() => change(index, null)}>从分支移除</button>}
            </div>
          </div> : <pre>{content}</pre>}
        </details>
      })}
    </div>
  </div>
}

function MessageMetrics({ steps }: { steps: ReplayStep[] }) {
  const calls = steps.filter(s => s.usage)
  const duration = steps.filter(s => s.durationMs !== undefined)
  const issues = steps.filter(s => firstSignal([s])).length
  return <div className="lab-row lab-meta">
    <b>整条回复</b>
    <span>{steps.length} 步</span>
    <span className={issues ? 'lab-warn' : undefined}>{issues ? issues + ' 步有异常线索' : '无已记录的异常'}</span>
    {!!duration.length && <span>调用耗时 {duration.length < steps.length ? '≥ ' : ''}{fmtDuration(duration.reduce((sum, s) => sum + s.durationMs!, 0))}</span>}
    {!!calls.length && <span>{calls.length < steps.length ? '≥ ' : calls.some(s => s.usage?.estimated) ? '约 ' : ''}{fmtTokens(calls.reduce((sum, s) => sum + totalTokens(s.usage), 0))} Token</span>}
  </div>
}

export function LabTrace({ source, step, select, fork, expectation }: {
  source: LabSource; step: ReplayStep; select: (step: ReplayStep) => void; fork: () => void; expectation: React.ReactNode
}) {
  const { context } = source
  const { steps } = context
  const index = steps.indexOf(step)
  const first = firstSignal(steps)
  const [playing, setPlaying] = useState(false)
  const advance = useRef(select)
  advance.current = select
  useEffect(() => {
    if (!playing) return
    if (index === steps.length - 1) { setPlaying(false); return }
    const timer = window.setTimeout(() => advance.current(steps[index + 1]!), 1800)
    return () => window.clearTimeout(timer)
  }, [playing, index, steps])
  const go = (s: ReplayStep) => { setPlaying(false); select(s) }
  const previous = steps[index - 1]
  const toolDefs = step.tools && context.parts[step.tools]
  return <div className="lab-surface lab-trace">
    <aside>
      <div className="lab-row lab-play">
        <strong>步骤 <span className="mono">{index + 1}/{steps.length}</span></strong>
        {steps.length > 1 && <div className="lab-push lab-row">
          <button className="btn btn-sm btn-ghost" aria-label="上一步" disabled={!previous} onClick={() => go(previous!)}><ChevronLeft /></button>
          <button className="btn btn-sm" aria-label={playing ? '暂停回放' : '播放轨迹'} onClick={() => {
            if (!playing && index === steps.length - 1) select(steps[0]!)
            setPlaying(!playing)
          }}>{playing ? <Pause /> : <Play />}</button>
          <button className="btn btn-sm btn-ghost" aria-label="下一步" disabled={index === steps.length - 1} onClick={() => go(steps[index + 1]!)}><ChevronRight /></button>
        </div>}
      </div>
      {first && <button className="btn btn-ghost lab-fail lab-jump" onClick={() => go(first)}><TriangleAlert />首个异常 · 第 {steps.indexOf(first) + 1} 步</button>}
      <div className="lab-steps">{steps.map((s, position) => <Stage step={s} key={s.id} position={position} selected={step === s} onSelect={() => go(s)} />)}</div>
    </aside>
    <section className="lab-stack lab-reading" key={step.id}>
      {source.origin.kind === 'message' && <MessageMetrics steps={steps} />}
      <div className="lab-row">
        <h2>{levelName[step.level]}</h2>
        <span className="mono">{[step.harness, step.model].filter(Boolean).join(' · ')}</span>
        <button className="btn btn-primary lab-push" disabled={step.incomplete || !step.messages.length} onClick={fork}><GitBranch />修改后试跑</button>
      </div>
      <div className="lab-row lab-meta">
        <span>输入约 {tokenSum(context, step).toLocaleString()} tokens</span>
        {step.usage && <span>{step.usage.estimated ? '估算' : '上报'} {fmtTokens(step.usage.inputTokens)} 入 / {fmtTokens(step.usage.outputTokens)} 出</span>}
        {step.durationMs !== undefined && <span>{fmtDuration(step.durationMs)}</span>}
        {toolDefs && toolDefs.kind === 'tools' && <span>{toolDefs.value.length} 个工具</span>}
        {step.attempt && <span>尝试 {step.attempt}</span>}
        {step.seq !== undefined && <span className="mono">事件 #{step.seq}</span>}
        {step.masked && <span className="lab-warn">含脱敏内容</span>}
      </div>
      {expectation}
      <InputMeter context={context} step={step} />
      {(step.warning || step.incomplete) && <p className="lab-warn">{step.warning} {step.incomplete && '输入不完整，只能查看。'}</p>}
      {step.error && <p className="lab-fail">{step.error}</p>}
      {step.signals?.map((item, i) => <p className="lab-warning" key={i}><strong>{item.label}</strong> {item.detail} {item.seq !== undefined && <span className="mono">#{item.seq}</span>}</p>)}
      <InputList context={context} step={step} previous={previous} />
      {step.items?.length ? <details className="lab-details">
        <summary>组装清单 · {step.items.length} 项</summary>
        {step.items.map((item, i) => <div key={i} className="lab-choice"><span>{item.title} {item.ref && <code>{item.ref}</code>}</span><small>{item.included ? '已选入' : item.reason || '未选入'}</small><span className="mono">{item.tokens}</span></div>)}
      </details> : null}
      {step.output && <div className="lab-original">
        <h3>当时的输出</h3>
        {step.output.content && <pre>{step.output.content}</pre>}
        {step.output.toolCalls?.map(c => <details key={c.id} open><summary>工具调用 · <code>{c.name}</code></summary><pre>{c.arguments}</pre></details>)}
      </div>}
    </section>
  </div>
}
