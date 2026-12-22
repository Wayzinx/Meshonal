import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Database,
  Eye,
  Gauge,
  GitCompareArrows,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react'
import type { EvalChangeEvent, EvalSuiteKind, EvalSuiteRun } from '@meshonal/core'
import { useAsync, useSource, type EvalSuiteJob, type EvalSuiteOverview, type StartEvalSuiteJobRequest } from '../../api'
import { Dialog, EmptyState, ErrorState, Segmented, SelectMenu, Skeleton, toast } from '../../components/ui'
import { fmtDuration, fmtRelative, fmtTokens } from '../../lib/format'
import { setQuery, useLocation } from '../../lib/router'
import { AnnotationQueuePanel } from './annotation-queue-panel'
import { outputTemplates, templateCases } from './output-templates'
import { comparisonBlocker, executionModeLabel, SuiteComparison, SuiteEvidence, SuiteTags } from './suite-evidence'
import { SuiteCasesPanel } from './suite-cases-panel'
import { SuiteRunDetailDrawer } from './suite-run-detail'
import './suites-tab.css'

const pct = (v: number) => `${(v * 100).toFixed(1)}%`

/** workflow 套件的上下文策略 A/B（docs/design/07）：先沿用空间配置跑一轮当基线，再换一档对比。 */
const CONTEXT_PRESETS = {
  space: { label: '沿用空间配置', config: undefined },
  full: { label: '全部内联（旧策略，对照组）', config: { contextInline: { maxTokens: 1_000_000, maxFileTokens: 1_000_000 } } },
  manifest: { label: '只给清单（输入全部按需读取）', config: { contextInline: { maxTokens: 0, maxFileTokens: 0 } } },
} satisfies Record<string, { label: string; config: StartEvalSuiteJobRequest['config'] }>
type ContextPreset = keyof typeof CONTEXT_PRESETS

const KIND_LABEL: Record<string, string> = {
  workflow: 'Workflow 端到端',
  steward: '管家 / 总管 Super Agent',
  skill: 'Skill 技能',
  node: '写型节点',
  lead: '需求 Lead',
}

const CHANGE_STATUS_LABEL: Record<string, string> = {
  advised: '待回归',
  queued: '排队中',
  running: '回归中',
  passed: '门禁通过',
  regressed: '发现退化',
  inconclusive: '证据不足或不可比',
  below_threshold: '未达到通过标准',
  failed: '执行失败',
}

/** 计算帕累托前沿（越左 Token 越低、越上 Pass^k 越高为优）。 */
function paretoIds(runs: EvalSuiteRun[]): Set<string> {
  const frontier = new Set<string>()
  for (const a of runs) {
    const dominated = runs.some(
      (b) =>
        b.id !== a.id &&
        b.summary.avgTokensPerTrial <= a.summary.avgTokensPerTrial &&
        b.summary.passPowK.rate >= a.summary.passPowK.rate &&
        (b.summary.avgTokensPerTrial < a.summary.avgTokensPerTrial || b.summary.passPowK.rate > a.summary.passPowK.rate),
    )
    if (!dominated) frontier.add(a.id)
  }
  return frontier
}

function ParetoChart({ runs, selectedIds }: { runs: EvalSuiteRun[]; selectedIds: Set<string> }) {
  const frontier = useMemo(() => paretoIds(runs), [runs])
  if (runs.length < 2) return null
  const W = 520, H = 200, padL = 44, padR = 20, padT = 18, padB = 30
  const maxTok = Math.max(1000, ...runs.map((r) => r.summary.avgTokensPerTrial)) * 1.12
  const minTok = Math.max(0, Math.min(...runs.map((r) => r.summary.avgTokensPerTrial)) * 0.85)
  const xOf = (tok: number) => padL + ((tok - minTok) / Math.max(1, maxTok - minTok)) * (W - padL - padR)
  const yOf = (rate: number) => padT + (1 - Math.max(0, Math.min(1, rate))) * (H - padT - padB)

  const frontierPts = runs
    .filter((r) => frontier.has(r.id))
    .sort((a, b) => a.summary.avgTokensPerTrial - b.summary.avgTokensPerTrial)
    .map((r) => `${xOf(r.summary.avgTokensPerTrial).toFixed(1)},${yOf(r.summary.passPowK.rate).toFixed(1)}`)
    .join(' ')

  return (
    <div className="st-pareto">
      <div className="st-sec-head">
        <h4>
          <TrendingUp /> 质量-成本帕累托前沿（X：均值 Token · Y：Pass^k 稳定性）
        </h4>
        <span className="faint st-hint">越靠左上角性价比越高；实心绿点位于帕累托前沿</span>
      </div>
      <svg className="st-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="质量与成本帕累托散点图">
        {[0, 0.25, 0.5, 0.75, 1].map((y) => (
          <g key={y}>
            <line x1={padL} y1={yOf(y)} x2={W - padR} y2={yOf(y)} className="st-grid" />
            <text x={padL - 6} y={yOf(y) + 3} textAnchor="end" className="st-axis-txt">
              {Math.round(y * 100)}%
            </text>
          </g>
        ))}
        <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} className="st-axis" />
        <line x1={padL} y1={padT} x2={padL} y2={H - padB} className="st-axis" />
        {frontierPts && <polyline points={frontierPts} className="st-frontier-line" fill="none" />}
        {runs.map((r) => {
          const x = xOf(r.summary.avgTokensPerTrial)
          const y = yOf(r.summary.passPowK.rate)
          const isFront = frontier.has(r.id)
          const isSel = selectedIds.has(r.id)
          return (
            <g key={r.id}>
              <circle cx={x} cy={y} r={isSel ? 6.5 : 5} className={`st-pt${isFront ? ' is-front' : ''}${isSel ? ' is-sel' : ''}`}>
                <title>{`${r.targetLabel}\nPass^${r.summary.passPowK.k}: ${pct(r.summary.passPowK.rate)} · Pass@1: ${pct(r.summary.passAt1.rate)}\n均值 Token: ${fmtTokens(r.summary.avgTokensPerTrial)} · 耗时: ${fmtDuration(r.summary.latencyMs.avg)}`}</title>
              </circle>
              <text x={x + 8} y={y + 3} className="st-pt-lbl">
                {r.targetLabel.length > 18 ? `${r.targetLabel.slice(0, 17)}…` : r.targetLabel}
              </text>
            </g>
          )
        })}
        <text x={(padL + W - padR) / 2} y={H - 6} textAnchor="middle" className="st-axis-txt">
          均值 Token / Trial（{fmtTokens(Math.round(minTok))} → {fmtTokens(Math.round(maxTok))}）
        </text>
      </svg>
    </div>
  )
}

function ChangeEventsBanner({
  events,
  onTrigger,
  busyKey,
}: {
  events: EvalChangeEvent[]
  onTrigger: (eventId: string, suiteId: string) => void
  busyKey?: string
}) {
  const recent = events.slice(0, 3)
  if (!recent.length) return null
  return (
    <section className="card st-chg-banner">
      <div className="st-sec-head">
        <h4><ShieldAlert /> 最近变更与回归门禁联动</h4>
        <span className="faint st-hint">修改 Skill / Workflow / 角色档案或采纳变更提案后自动关联绑定套件</span>
      </div>
      <div className="st-chg-list">
        {recent.map((ev) => (
          <div key={ev.id} className="st-chg-row">
            <div className="st-chg-meta">
              <b>{ev.summary}</b>
              <span className="faint">{ev.actor ?? 'system'} · {fmtRelative(ev.at)}{ev.reason ? ` · ${ev.reason}` : ''}</span>
            </div>
            <div className="st-chg-suites">
              {ev.matchedSuites.map((m) => {
                const k = `${ev.id}:${m.suiteId}`
                return (
                  <div key={m.suiteId} className={`st-chg-pill is-${m.status}`}>
                    <span className="mono">{m.suiteTitle}</span>
                    <b>{CHANGE_STATUS_LABEL[m.status] ?? m.status}</b>
                    {m.status !== 'inconclusive' && m.passPowK !== undefined && <span className="mono num">Pass^k {pct(m.passPowK)}</span>}
                    {!!m.gateWarnings?.length && <details className="st-gate-reasons">
                      <summary>{m.gatePassed ? '结论范围' : '查看原因'}（{m.gateWarnings.length}）</summary>
                      {m.gateWarnings.map(reason => <p key={reason}>{reason}</p>)}
                    </details>}
                    {(['advised', 'failed', 'regressed', 'below_threshold', 'inconclusive'].includes(m.status)) && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        disabled={busyKey === k}
                        onClick={() => onTrigger(ev.id, m.suiteId)}
                      >
                        <Play /> {busyKey === k ? '启动中' : '跑回归'}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function SuitesTab() {
  const ds = useSource()
  const q = useAsync((s) => s.evalSuites(), [])
  const chgQ = useAsync((s) => s.evalChangeEvents().catch(() => [] as EvalChangeEvent[]), [])

  const { query } = useLocation()
  const suiteId = query.get('suite')
  const caseId = query.get('case')
  const selectSuite = (id?: string) => setQuery({ suite: id, case: undefined })
  const [subTab, setSubTab] = useState<'overview' | 'cases' | 'annotations'>(caseId ? 'cases' : 'overview')
  useEffect(() => { if (caseId) setSubTab('cases') }, [caseId])
  const [unsaved, setUnsaved] = useState(false)
  const canLeaveDraft = () => !unsaved || window.confirm('评测套件有未保存的修改，切换后会丢失。继续？')
  const [baseId, setBaseId] = useState<string>('')
  const [candId, setCandId] = useState<string>('')
  const [inspectRunId, setInspectRunId] = useState<string>()

  // 后台评测任务轮询
  const [activeJob, setActiveJob] = useState<EvalSuiteJob>()
  const [busyChg, setBusyChg] = useState<string>()

  // 一键运行弹窗
  const [runOpen, setRunOpen] = useState(false)
  const [runLabel, setRunLabel] = useState('')
  const [runRepeats, setRunRepeats] = useState(1)
  const [runOffline, setRunOffline] = useState(true)
  const [runSkillMode, setRunSkillMode] = useState<'with_vs_without' | 'version_compare'>('with_vs_without')
  const [runContext, setRunContext] = useState<ContextPreset>('space')
  const [runAutoSample, setRunAutoSample] = useState(true)
  const [startingRun, setStartingRun] = useState(false)

  // 新建套件弹窗
  const [newOpen, setNewOpen] = useState(false)
  const [newId, setNewId] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newKind, setNewKind] = useState<EvalSuiteKind>('steward')
  const [newTarget, setNewTarget] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [templateId, setTemplateId] = useState('')
  const [outputPath, setOutputPath] = useState('')
  const template = outputTemplates.find(t => t.id === templateId)
  const preview = template?.examples[0]
  function selectTemplate(id: string) {
    const next = outputTemplates.find(t => t.id === id)
    if (!newTitle || newTitle === template?.title) setNewTitle(next?.title ?? '')
    if (!newId || newId === `output-${templateId}`) setNewId(next ? `output-${id}` : '')
    setTemplateId(id)
  }
  const [creating, setCreating] = useState(false)

  const suites = q.data ?? []
  const current: EvalSuiteOverview | undefined = suiteId ? suites.find((s) => s.suiteId === suiteId) : suites[0]

  useEffect(() => {
    if (!current) return
    setCandId(current.runs[0]?.id ?? '')
    setBaseId(current.runs[1]?.id ?? current.runs[0]?.id ?? '')
    if (current.activeJob && (!activeJob || activeJob.id !== current.activeJob.id)) {
      setActiveJob(current.activeJob)
    }
  }, [current?.suiteId, current?.latestRun?.id])

  const baseline = current?.runs.find((r) => r.id === baseId)
  const candidate = current?.runs.find((r) => r.id === candId)
  const blocked = baseline && candidate && baseId !== candId ? comparisonBlocker(baseline, candidate) : undefined
  const canCompare = !!baseline && !!candidate && baseId !== candId && !blocked
  const comparison = useAsync(
    (source) => current && canCompare
      ? source.compareEvalSuites({ suiteId: current.suiteId, baselineRunId: baseId, candidateRunId: candId })
      : Promise.resolve(undefined),
    [current?.suiteId, baseId, candId, canCompare],
  )

  // 轮询正在执行的后台套件任务
  useEffect(() => {
    if (!activeJob || activeJob.status !== 'running') return
    let alive = true
    const timer = setInterval(() => {
      void ds.evalSuiteJob(activeJob.id)
        .then((next) => {
          if (!alive) return
          setActiveJob(next)
          if (next.status !== 'running') {
            q.reload()
            chgQ.reload()
            if (next.status === 'succeeded') {
              toast(`套件「${next.suiteTitle}」评测完成`, {
                body: next.gate && !next.gate.passed ? next.gate.warnings.join('；') : '请查看有效试跑数、证据不足记录与门禁结论。',
                tone: next.gate && !next.gate.passed ? 'failed' : undefined,
              })
            } else {
              toast(`套件「${next.suiteTitle}」执行失败`, { body: next.error, tone: 'failed' })
            }
          }
        })
        .catch(() => {})
    }, 1200)
    return () => { alive = false; clearInterval(timer) }
  }, [ds, activeJob?.id, activeJob?.status])

  function openRunDialog() {
    if (!current) return
    setRunLabel('')
    setRunRepeats(current.manifest?.config?.repeats ?? 1)
    setRunOffline(current.manifest?.config?.offline ?? current.kind === 'steward')
    setRunSkillMode(current.manifest?.config?.skillMode ?? 'with_vs_without')
    setRunContext('space')
    setRunAutoSample(true)
    setRunOpen(true)
  }

  async function startRun() {
    if (!current) return
    setStartingRun(true)
    try {
      const job = await ds.startEvalSuiteJob(current.suiteId, {
        targetLabel: runLabel.trim() || undefined,
        repeats: runRepeats,
        offline: current.kind === 'steward' ? runOffline : undefined,
        mode: current.kind === 'skill' ? runSkillMode : undefined,
        config: current.kind === 'workflow' ? CONTEXT_PRESETS[runContext].config : undefined,
        autoEnqueueAnnotations: runAutoSample,
      })
      setActiveJob(job)
      setRunOpen(false)
      if (job.status !== 'running') {
        q.reload()
        chgQ.reload()
      }
      toast('已启动基准评测任务', { body: `${current.suiteTitle} · repeats=${runRepeats}` })
    } catch (e) {
      toast('启动评测失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setStartingRun(false)
    }
  }

  async function createSuite() {
    const id = newId.trim()
    const title = newTitle.trim()
    if (!id || !title) {
      toast('请填写套件 ID 和名称', { tone: 'failed' })
      return
    }
    if (suites.some(s => s.suiteId === id)) {
      toast('套件 ID 已存在，请换一个 ID 以保留已有用例', { tone: 'failed' })
      return
    }
    if (template && newKind === 'workflow' && !outputPath.trim()) {
      toast('请填写要核对的工作流产物路径', { tone: 'failed' })
      return
    }
    if (template && newKind !== 'steward' && !newTarget.trim()) {
      toast('请选择要评测的技能、工作流或角色', { tone: 'failed' })
      return
    }
    setCreating(true)
    try {
      const config =
        newKind === 'skill' && newTarget.trim() ? { skillName: newTarget.trim() }
          : newKind === 'workflow' && newTarget.trim() ? { workflowId: newTarget.trim() }
            : newKind === 'node' && newTarget.trim() ? { role: newTarget.trim() }
              : newKind === 'steward' ? { offline: !template }
                : undefined
      const bindings = newTarget.trim()
        ? [{ kind: (newKind === 'node' ? 'role' : newKind === 'lead' ? 'workflow' : newKind) as 'skill' | 'workflow' | 'role' | 'steward', targetId: newTarget.trim(), mode: 'advise' as const }]
        : newKind === 'steward'
          ? [{ kind: 'steward' as const, targetId: '*', mode: 'advise' as const }]
          : []
      const cases = template && templateCases(template, newKind, outputPath)
      await ds.createEvalSuite({ id, title, kind: newKind, description: newDesc.trim() || undefined, config, bindings, cases })
      setNewOpen(false)
      setNewId(''); setNewTitle(''); setNewTarget(''); setNewDesc(''); setTemplateId(''); setOutputPath('')
      selectSuite(id)
      setSubTab('cases')
      q.reload()
      toast('已创建基准套件', { body: cases ? `已加入 ${cases.length} 条用例。确认输入和期望后，点击「一键运行」。` : `${title}（${id}），现在可以直接添加用例并一键运行`, tone: 'success' })
    } catch (e) {
      toast('创建套件失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setCreating(false)
    }
  }

  async function triggerChangeSuite(eventId: string, targetSuiteId: string) {
    const k = `${eventId}:${targetSuiteId}`
    setBusyChg(k)
    try {
      const res = await ds.triggerEvalChangeEvent(eventId, targetSuiteId)
      if (res.jobs[0]) setActiveJob(res.jobs[0])
      chgQ.reload()
      q.reload()
      toast('已触发变更回归评测', { body: targetSuiteId })
    } catch (e) {
      toast('触发回归失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setBusyChg(undefined)
    }
  }

  const newSuiteModal = (
    <Dialog
      open={newOpen}
      onClose={() => setNewOpen(false)}
      title="新建基准评测套件"
      description="在平台内直接管理用例集、一键执行并绑定变更回归门禁。"
      footer={
        <>
          <button type="button" className="btn" onClick={() => setNewOpen(false)}>取消</button>
          <button type="button" className="btn btn-primary" disabled={creating} onClick={() => void createSuite()}>
            {creating ? '创建中…' : template ? `创建并查看 ${template.examples.length} 条用例` : '创建并去加用例'}
          </button>
        </>
      }
    >
      <div className="st-form">
        <label>
          <span className="field-label">从输出回归模板开始</span>
          <SelectMenu ariaLabel="输出回归模板" value={templateId} fullWidth onChange={selectTemplate}
            options={[{ value: '', label: '空白套件' }, ...outputTemplates.map(t => ({ value: t.id, label: `${t.title} · ${t.examples.length} 条` }))]} />
        </label>
        {preview && <div className="st-expect" role="status">
          <strong>用例示例 · {preview.title}</strong>
          <span>{preview.prompt}</span>
          <span>必须包含「{preview.expected}」，不能包含「{preview.forbidden}」。</span>
          <p className="st-hint">创建时只保存问题和检查规则。运行后才会有成绩。{newKind === 'steward' && '运行默认使用已配置的在线模型，可能产生费用。'}</p>
        </div>}
        {template && newKind === 'workflow' && <label>
          <span className="field-label">要核对的交付产物路径</span>
          <input className="input mono" value={outputPath} onChange={e => setOutputPath(e.target.value)} placeholder="例如 report/summary.md" />
        </label>}
        <div className="st-form-grid">
          <label>
            <span className="field-label">套件 ID（字母/数字/短横线）</span>
            <input className="input mono" value={newId} onChange={(e) => setNewId(e.target.value)} placeholder="steward-core / skill-greeting" />
          </label>
          <label>
            <span className="field-label">评测对象类型</span>
            <SelectMenu ariaLabel="评测对象类型" value={newKind} fullWidth onChange={nextValue => { setNewKind(nextValue as EvalSuiteKind); setNewTarget('') }}
              options={[
                { value: 'steward', label: '管家 / 总管 Super Agent' },
                { value: 'skill', label: 'Skill 技能' },
                { value: 'workflow', label: 'Workflow 端到端' },
                { value: 'node', label: '写型生产节点' },
              ]} />
          </label>
        </div>
        <label>
          <span className="field-label">套件名称</span>
          <input className="input" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="例如：管家核心回归套件" />
        </label>
        {newKind !== 'steward' && (
          <label>
            <span className="field-label">
              {newKind === 'skill' ? '关联技能名（skills/<name>）' : newKind === 'workflow' ? '关联流水线 ID' : '关联角色（如 dev / pm / architect）'}
            </span>
            <input className="input mono" value={newTarget} onChange={(e) => setNewTarget(e.target.value)} placeholder={newKind === 'skill' ? 'greeting' : newKind === 'workflow' ? 'sdlc' : 'dev'} />
          </label>
        )}
        <label>
          <span className="field-label">说明（可选）</span>
          <input className="input" value={newDesc} onChange={(e) => setNewDesc(e.target.value)} placeholder="简述该套件守护的核心质量目标" />
        </label>
      </div>
    </Dialog>
  )

  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data) return <div className="st-wrap"><Skeleton h={100} /><Skeleton h={200} /></div>
  if ((suiteId && !current && !q.loading) || (caseId && !suiteId)) {
    return <EmptyState icon={Database} title={suiteId ? `找不到基准套件「${suiteId}」` : '用例链接缺少套件 ID'}
      body="请确认当前空间和套件 ID，或返回列表重新选择。"
      action={<button type="button" className="btn btn-primary" onClick={() => selectSuite()}>返回套件列表</button>} />
  }
  if (suiteId && !current) return <Skeleton h={140} />
  if (!suites.length) {
    return (
      <div className="st-wrap">
        <ChangeEventsBanner events={chgQ.data ?? []} onTrigger={triggerChangeSuite} busyKey={busyChg} />
        <div className="card">
          <EmptyState
            icon={Gauge}
            title="还没有基准套件"
            body="新建套件时可直接选择订单、费用或协作模板。也可以从运行轨迹和管家对话中添加回归用例。"
            action={
              <button type="button" className="btn btn-primary" onClick={() => setNewOpen(true)}>
                <Plus /> 新建基准套件
              </button>
            }
          />
        </div>
        {newSuiteModal}
      </div>
    )
  }

  const latest = current?.latestRun
  const chartRuns = latest?.snapshot?.executionMode === 'live' && latest.cases.some(c => c.checksContent) && !blocked && !comparison.data?.incomparableReason
    ? current!.runs.filter((r) => !comparisonBlocker(latest, r))
    : []
  const hasCases = current!.caseCount > 0 || !!current!.triggerCaseCount
  const selectedJob = activeJob?.suiteId === current!.suiteId ? activeJob : current!.activeJob
  const canRun = hasCases && !unsaved && selectedJob?.status !== 'running'

  return (
    <div className="st-wrap">
      <ChangeEventsBanner events={chgQ.data ?? []} onTrigger={triggerChangeSuite} busyKey={busyChg} />

      <div className="ev-toolbar">
        {suites.length <= 5 ? (
          <Segmented
            size="sm"
            ariaLabel="选择基准套件"
            value={current!.suiteId}
            onChange={(v) => { if (v !== current!.suiteId) selectSuite(v) }}
            options={suites.map((s) => ({ value: s.suiteId, label: `${s.suiteTitle} (${s.runCount})` }))}
          />
        ) : (
          <SelectMenu size="sm" ariaLabel="选择基准套件" value={current!.suiteId} onChange={selectSuite}
            options={suites.map(s => ({ value: s.suiteId, label: `${s.suiteTitle} (${s.runCount})` }))} />
        )}
        <span className="faint ev-toolbar-hint">
          {KIND_LABEL[current!.kind] ?? current!.kind} · {current!.caseCount} 条用例
          {current!.triggerCaseCount ? `（含 ${current!.triggerCaseCount} 条 Trigger）` : ''}
        </span>
        <span style={{ flex: 1 }} />
        <div className="st-btn-row">
          <button type="button" className="btn btn-xs" onClick={() => setNewOpen(true)}>
            <Plus /> 新建套件
          </button>
          <button type="button" className="btn btn-xs btn-primary" disabled={!canRun} title={unsaved ? '先保存修改再运行' : !hasCases ? '先添加用例' : undefined} onClick={openRunDialog}>
            <Play /> {selectedJob?.status === 'running' ? '运行中…' : '一键运行'}
          </button>
        </div>
      </div>

      {activeJob && activeJob.suiteId === current!.suiteId && (
        <section className={`card st-job is-${activeJob.status === 'succeeded' && activeJob.gate?.passed !== true ? 'complete' : activeJob.status}`}>
          <div className="st-sec-head">
            <h4>
              {activeJob.status === 'running' ? <RefreshCw className="st-spin" /> : activeJob.status === 'succeeded' && activeJob.gate?.passed ? <CheckCircle2 /> : activeJob.status === 'succeeded' && !activeJob.gate ? <Gauge /> : <AlertTriangle />}
              任务 {activeJob.id} · {activeJob.suiteTitle}（{activeJob.progress.message ?? activeJob.status}）
            </h4>
            <span className="mono faint num">
              {activeJob.progress.completed}/{activeJob.progress.total}
              {activeJob.triggerReport ? ` · Trigger F1 ${pct(activeJob.triggerReport.f1)} / 误触发 ${pct(activeJob.triggerReport.falseTriggerRate)}` : ''}
            </span>
          </div>
          {activeJob.status === 'running' && (
            <div className="st-progress"><div style={{ transform: `scaleX(${Math.min(1, activeJob.progress.completed / Math.max(1, activeJob.progress.total))})` }} /></div>
          )}
          {activeJob.error && <p className="sc-bad" style={{ margin: 0 }}>{activeJob.error}</p>}
          {activeJob.gate && !activeJob.gate.passed && (
            <ul className="st-warn-list">{activeJob.gate.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
          )}
        </section>
      )}

      <div className="st-subtabs">
        <Segmented
          size="sm"
          ariaLabel="套件视图"
          value={subTab}
          onChange={(v) => { if (v !== subTab && canLeaveDraft()) setSubTab(v as typeof subTab) }}
          options={[
            { value: 'overview', label: '概览与 A/B 对比', icon: Gauge },
            { value: 'cases', label: `用例集与门禁 (${current!.caseCount})`, icon: Database },
            { value: 'annotations', label: '人工标注与评委校准', icon: ClipboardCheck },
          ]}
        />
      </div>

      {subTab === 'cases' ? (
        <SuiteCasesPanel
          key={current!.suiteId}
          suiteId={current!.suiteId}
          suiteKind={current!.kind}
          initialCaseId={caseId ?? undefined}
          initialBindings={current!.bindings ?? []}
          onChanged={() => { q.reload(); chgQ.reload() }}
          onDraftChange={setUnsaved}
        />
      ) : subTab === 'annotations' ? (
        <AnnotationQueuePanel suiteId={current!.suiteId} latestRunId={latest?.id} />
      ) : (
        <>
          {!latest ? (
            <div className="card">
              <EmptyState
                icon={Play}
                title={hasCases ? '该套件尚未运行过' : '先为套件添加用例'}
                body={hasCases ? '检查用例的预期输出后，运行基准并查看每次试跑的结果。' : '填写输入和期望输出，保存后即可运行。'}
                action={hasCases
                  ? <button type="button" className="btn btn-primary" disabled={!canRun} onClick={openRunDialog}><Play /> 立即运行基准</button>
                  : <button type="button" className="btn btn-primary" onClick={() => setSubTab('cases')}><Plus /> 去添加用例</button>}
              />
            </div>
          ) : (
            <section className="card st-hero">
              <div className="st-sec-head">
                <h4>最近运行 · {latest.targetLabel}</h4>
                <button type="button" className="btn btn-xs" onClick={() => setInspectRunId(latest.id)}><Eye /> 查看试跑明细</button>
              </div>
              <SuiteEvidence run={latest} />
              <SuiteTags run={latest} />
              <ParetoChart runs={chartRuns} selectedIds={new Set([baseId, candId])} />
            </section>
          )}

          {current!.runs.length > 0 && (
            <section className="card st-runs">
              <div className="st-sec-head">
                <h4>
                  <GitCompareArrows /> 历史运行与基线 A/B 对比（点行下钻 Trial Trace）
                </h4>
                {current!.runs.length >= 2 && (
                  <div className="st-compare-pick">
                    <label className="faint">
                      基线
                      <SelectMenu ariaLabel="基线" value={baseId} fullWidth className="mono" onChange={setBaseId}
                        options={current!.runs.map(r => ({ value: r.id, label: r.targetLabel, description: `${r.id} · 重复 ${r.repeats} 次` }))} />
                    </label>
                    <label className="faint">
                      候选
                      <SelectMenu ariaLabel="候选" value={candId} fullWidth className="mono" onChange={setCandId}
                        options={current!.runs.map(r => ({ value: r.id, label: r.targetLabel, description: `${r.id} · 重复 ${r.repeats} 次` }))} />
                    </label>
                  </div>
                )}
              </div>

              {current!.runs.length >= 2 && (
                baseId === candId ? <div className="st-diff" role="status">请选择两次不同的运行。</div>
                  : canCompare && comparison.loading ? <div className="st-diff" role="status" aria-label="核对两轮结果"><Skeleton w="46%" h={16} /></div>
                    : comparison.error ? <ErrorState compact error={comparison.error} title="无法对比运行" onRetry={comparison.reload} />
                      : <SuiteComparison diff={comparison.data} blocked={blocked} />
              )}

              <div className="sc-wrap">
                <table className="table st-table">
                  <thead>
                    <tr>
                      <th>版本 / 配置</th>
                      <th>配方指纹</th>
                      <th className="r">有效 / 全部</th>
                      <th className="r">缺证</th>
                      <th className="r">Pass@1</th>
                      <th className="r">Pass^k</th>
                      <th className="r">均值 Token</th>
                      <th className="r">P95 耗时</th>
                      <th className="r">运行时间</th>
                      <th className="r">轨迹</th>
                    </tr>
                  </thead>
                  <tbody>
                    {current!.runs.map((r) => (
                      <tr
                        key={r.id}
                        className={`st-run-row${r.id === candId ? ' is-cand' : r.id === baseId ? ' is-base' : ''}`}
                        onClick={() => setInspectRunId(r.id)}
                      >
                        <td><b>{r.targetLabel}</b><span className="sc-sub">{executionModeLabel(r.snapshot?.executionMode)}</span></td>
                        <td className="mono faint">{r.targetRecipeKey ?? '—'}</td>
                        <td className="r mono num">{r.summary.passAt1.n}/{r.summary.totalTrials}</td>
                        <td className={`r mono num${r.summary.insufficientTrials ? ' sc-warn' : ''}`}>{r.summary.insufficientTrials}</td>
                        <td className="r mono num">{r.summary.passAt1.n ? pct(r.summary.passAt1.rate) : '—'}</td>
                        <td className="r mono num"><b>{r.summary.passAt1.n ? pct(r.summary.passPowK.rate) : '—'}</b></td>
                        <td className="r mono num">{fmtTokens(r.summary.avgTokensPerTrial)}</td>
                        <td className="r mono num">{fmtDuration(r.summary.latencyMs.p95)}</td>
                        <td className="r faint">{fmtRelative(r.startedAt)}</td>
                        <td className="r">
                          <button type="button" className="btn btn-xs btn-ghost" onClick={(e) => { e.stopPropagation(); setInspectRunId(r.id) }}>
                            <Eye /> 明细
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      <SuiteRunDetailDrawer suiteId={current!.suiteId} runId={inspectRunId} onClose={() => setInspectRunId(undefined)} />

      <Dialog
        open={runOpen}
        onClose={() => setRunOpen(false)}
        title={`运行基准套件 · ${current!.suiteTitle}`}
        description="默认门禁要求所有用例连续通过且没有回归。离线、模拟或仅检查过程的结果不能验证在线输出。"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setRunOpen(false)}>取消</button>
            <button type="button" className="btn btn-primary" disabled={startingRun} onClick={() => void startRun()}>
              <Play /> {startingRun ? '启动中…' : '开始评测'}
            </button>
          </>
        }
      >
        <div className="st-form">
          <div className="st-form-grid">
            <label>
              <span className="field-label">本次版本标签（可选）</span>
              <input className="input" value={runLabel} onChange={(e) => setRunLabel(e.target.value)} placeholder="例如：prompt-v3 / sonnet-4" />
            </label>
            <label>
              <span className="field-label">重复次数 k（用于 Pass^k）</span>
              <input className="input mono" type="number" min={1} max={10} value={runRepeats} onChange={(e) => setRunRepeats(Math.max(1, Math.min(10, Number(e.target.value) || 1)))} />
            </label>
          </div>
          {current!.kind === 'steward' && (
            <label className="st-check-row">
              <input type="checkbox" checked={runOffline} onChange={(e) => setRunOffline(e.target.checked)} />
              <span>{runOffline ? '使用离线模式，仅验证本地规则，不调用在线管家模型。' : '当前使用在线管家模型，可能产生费用。未配置模型时执行会失败，勾选后改用离线模式。'}</span>
            </label>
          )}
          {current!.kind === 'skill' && (
            <label>
              <span className="field-label">技能对比模式</span>
              <SelectMenu ariaLabel="技能对比模式" value={runSkillMode} fullWidth onChange={nextValue => setRunSkillMode(nextValue as 'with_vs_without' | 'version_compare')}
                options={[
                  { value: 'with_vs_without', label: '有无该 Skill 配对增益（with vs without）' },
                  { value: 'version_compare', label: '新旧版本对比（version_compare）' },
                ]} />
            </label>
          )}
          {current!.kind === 'workflow' && (
            <label>
              <span className="field-label">上下文策略（A/B）</span>
              <SelectMenu ariaLabel="上下文策略" value={runContext} fullWidth onChange={setRunContext}
                options={Object.entries(CONTEXT_PRESETS).map(([value, preset]) => ({ value: value as ContextPreset, label: preset.label }))} />
            </label>
          )}
          <label className="st-check-row">
            <input type="checkbox" checked={runAutoSample} onChange={(e) => setRunAutoSample(e.target.checked)} />
            <span>跑完后自动抽样失败/边界 Trial 进入人工标注队列（用于持续校准评委）</span>
          </label>
        </div>
      </Dialog>

      {newSuiteModal}
    </div>
  )
}
