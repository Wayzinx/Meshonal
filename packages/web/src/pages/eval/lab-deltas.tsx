import type { LabReport, LabSource, LabTrial, ReplayStep } from '@meshonal/core'
import { useAsync } from '../../api'
import { fmtDuration, totalTokens } from '../../lib/format'
import { scores, titles } from './lab-graph'
import { matchesRule, numeric, quickRule } from './task-metrics'

type Value = number | undefined
type Row = {
  title: string; goal?: string; a: Value; b: Value
  format: (n: number) => string; higher?: boolean; binary?: boolean; approx?: boolean
}

function finalReply(step: ReplayStep | undefined) {
  if (!step?.error && !step?.incomplete && !step?.output?.toolCalls?.length) return step?.output?.content
}

function Original({ report, source }: { report: LabReport; source?: LabSource }) {
  const { plan } = report
  const q = useAsync(s => source?.fingerprint === plan.fingerprint ? Promise.resolve(source) : s.labSource(plan.origin), [report.id, source?.fingerprint])
  if (!q.data || q.data.fingerprint !== plan.fingerprint) return null
  const steps = q.data.context.steps
  const first = steps.find(s => s.id === plan.stepId)
  if (!first) return null
  const last = plan.mode === 'continue' ? steps.slice(steps.indexOf(first)).filter(s => s.invocationId === first.invocationId).at(-1) : first
  const text = finalReply(last)
  const rule = quickRule(plan.workflow)
  if (!text) return null
  return <details className="lab-details">
    <summary>查看当时的回复{rule && (matchesRule(rule, text) ? ' · 符合回答预期' : ' · 不符合回答预期')}</summary>
    <pre>{text}</pre>
  </details>
}

function delta({ a, b, higher, binary, format, approx }: Row) {
  if (a === undefined || b === undefined) return '—'
  if (a === b) return approx ? '约持平' : '持平'
  const better = higher ? b > a : b < a
  return <span className={better ? 'em-better' : 'em-worse'}>
    {binary ? better ? '转为通过' : '转为失败' : (approx ? '约 ' : '') + (b > a ? '+' : '−') + format(Math.abs(b - a))}
  </span>
}

function toolErrors(t?: LabTrial) {
  const calls = t?.spans.filter(s => s.kind === 'tool')
  if (!calls?.length || calls.some(s => s.status !== 'ok' && s.status !== 'error')) return
  return calls.filter(s => s.status === 'error').length
}

function metrics(report: LabReport, a?: LabTrial, b?: LabTrial): Row[] {
  const point = (n: number) => numeric(n) + ' 分'
  const rows: Row[] = []
  const rules = report.plan.workflow.nodes.filter(scores)
  const score = (t?: LabTrial) => t?.verdict?.outcome === 'insufficient' ? undefined : t?.verdict?.score
  if (rules.length) rows.push({ title: '综合得分', a: score(a), b: score(b), higher: true, format: point })
  for (const rule of rules) {
    const binary = rule.kind !== 'judge'
    const read = (t?: LabTrial) => {
      const check = t?.verdict?.checks.find(c => c.id === rule.id)
      if (!check || check.outcome === 'insufficient') return
      return binary ? Number(check.outcome === 'pass') : check.score
    }
    const goal = rule.kind === 'tokens' ? '≤ ' + rule.limit : rule.kind === 'judge' ? '≥ ' + rule.limit + ' 分' : rule.value
    rows.push({ title: titles[rule.kind], goal, a: read(a), b: read(b), higher: true, binary, format: binary ? n => n ? '通过' : '未通过' : point })
  }
  const tokens = (t?: LabTrial) => t?.usage && totalTokens(t.usage)
  const cost = (t?: LabTrial) => t?.usage?.unpricedTokens ? undefined : t?.usage?.costUsd
  rows.push({ title: '执行耗时', a: a?.durationMs, b: b?.durationMs, format: fmtDuration },
    { title: 'Token 用量', a: tokens(a), b: tokens(b), approx: a?.usage?.estimated || b?.usage?.estimated, format: numeric })
  if (cost(a) !== undefined || cost(b) !== undefined) rows.push({ title: '模型成本', a: cost(a), b: cost(b), format: n => '$' + numeric(n) })
  if (toolErrors(a) !== undefined || toolErrors(b) !== undefined) rows.push({ title: '工具失败次数', a: toolErrors(a), b: toolErrors(b), format: numeric })
  return rows
}

export function LabDeltas({ report, source, a, b }: { report: LabReport; source?: LabSource; a?: LabTrial; b?: LabTrial }) {
  const paired = a?.status === 'completed' && b?.status === 'completed'
  const name = (id: string) => id + (id.endsWith('+') ? ' · 修改后' : ' · 原输入')
  return <div>
    {paired && <>
      <table className="em-deltas">
        <thead><tr><th>本轮指标</th><th>{name(a.variant)}</th><th>{name(b.variant)}</th><th>变化</th></tr></thead>
        <tbody>{metrics(report, a, b).map((row, i) => <tr key={i}>
          <th scope="row">{row.title}{row.goal && <small title={row.goal}>{row.goal.slice(0, 100)}</small>}</th>
          {[row.a, row.b].map((v, j) => <td key={j}>{v === undefined ? '—' : (row.approx ? '约 ' : '') + row.format(v)}</td>)}
          <td>{delta(row)}</td>
        </tr>)}</tbody>
      </table>
      <p className="lab-meta">两列均为本次试跑结果。用量不含独立裁判，规则得分只反映所设的检查项。</p>
    </>}
    <Original report={report} source={source} />
  </div>
}
