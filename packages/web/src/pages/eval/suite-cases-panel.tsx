import { useEffect, useState } from 'react'
import { Edit3, Link2, Plus, Power, Save, Trash2 } from 'lucide-react'
import type { EvalCaseDifficulty, EvalSuiteBinding, EvalSuiteCase, EvalSuiteKind, HybridGraderSpec } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { useUnsavedChanges } from '../../lib/use-unsaved-changes'
import { SelectMenu, Dialog, EmptyState, ErrorState, Skeleton, toast } from '../../components/ui'

const GRADER_PRESETS: Array<{ label: string; spec: HybridGraderSpec }> = [
  { label: '文本包含', spec: { deterministic: [{ kind: 'includes', value: '预期关键词' }] } },
  { label: '字段断言', spec: { deterministic: [{ kind: 'field_assert', path: 'status', op: 'equals', value: 'done' }] } },
  { label: '无空转轨迹', spec: { trajectory: [{ kind: 'no_bottlenecks', kinds: ['hollow_execution', 'guard_violation', 'repeated_failure'] }] } },
  { label: '轨迹工具无报错', spec: { trajectory: [{ kind: 'max_tool_errors', max: 0 }] } },
]

function graderSummary(g: HybridGraderSpec): string {
  const parts: string[] = []
  if (g.deterministic?.length) parts.push(`L1×${g.deterministic.length}`)
  if (g.trajectory?.length) parts.push(`L2×${g.trajectory.length}`)
  if (g.rubric) parts.push(`L3(${g.rubric.dimensions.length}维)`)
  return parts.join(' · ') || '空'
}

export function SuiteCasesPanel({
  suiteId,
  suiteKind,
  initialBindings,
  onChanged,
  onDraftChange,
}: {
  suiteId: string
  suiteKind: EvalSuiteKind
  initialBindings: EvalSuiteBinding[]
  onChanged: () => void
  onDraftChange: (dirty: boolean) => void
}) {
  const ds = useSource()
  const q = useAsync((s) => s.evalSuiteCases(suiteId), [suiteId])
  const [saved, setSaved] = useState<{ before: typeof q.data; cases: EvalSuiteCase[] }>()
  const serverCases = saved && q.data === saved.before ? saved.cases : q.data?.cases ?? []
  const [draft, setDraft] = useState<{ base: EvalSuiteCase[]; cases: EvalSuiteCase[] }>()
  const cases = draft?.cases ?? serverCases
  const dirty = draft !== undefined && draft.base !== draft.cases
  const conflict = dirty && JSON.stringify(draft.base) !== JSON.stringify(serverCases)
  const setCases = (update: (current: EvalSuiteCase[]) => EvalSuiteCase[]) => {
    setDraft(previous => ({ base: previous?.base ?? serverCases, cases: update(previous?.cases ?? serverCases) }))
  }
  const [saving, setSaving] = useState(false)

  // 用例编辑弹窗
  const [editIdx, setEditIdx] = useState<number | 'new' | null>(null)
  const [fId, setFId] = useState('')
  const [fTitle, setFTitle] = useState('')
  const [fDiff, setFDiff] = useState<EvalCaseDifficulty>('P0')
  const [fTags, setFTags] = useState('')
  const [fInputJson, setFInputJson] = useState('{}')
  const [fGraderJson, setFGraderJson] = useState('{}')
  const [fErr, setFErr] = useState<string>()

  // 变更回归绑定
  const [bindingDraft, setBindingDraft] = useState<EvalSuiteBinding[]>()
  const bindings = bindingDraft ?? initialBindings
  const setBindings = (update: (current: EvalSuiteBinding[]) => EvalSuiteBinding[]) => {
    setBindingDraft(previous => update(previous ?? initialBindings))
  }
  const [savingBind, setSavingBind] = useState(false)
  const unsaved = dirty || editIdx !== null || (bindingDraft !== undefined && JSON.stringify(bindingDraft) !== JSON.stringify(initialBindings))
  useUnsavedChanges(unsaved, '评测套件')
  useEffect(() => { onDraftChange(unsaved); return () => onDraftChange(false) }, [onDraftChange, unsaved])

  function closeCase() {
    if (!dirty) setDraft(undefined)
    setEditIdx(null)
  }

  function openNewCase() {
    if (!draft) setDraft({ base: serverCases, cases: serverCases })
    setEditIdx('new')
    setFId(`case-${cases.length + 1}`)
    setFTitle('')
    setFDiff('P0')
    setFTags(suiteKind)
    setFInputJson(
      suiteKind === 'steward'
        ? JSON.stringify({ text: '帮我查一下最近的订单导出需求' }, null, 2)
        : suiteKind === 'workflow'
          ? JSON.stringify({ title: '实现 CSV 导出', prd: '支持将订单列表导出为 CSV 文件并补充单测。' }, null, 2)
          : JSON.stringify({ prompt: '请完成指定任务' }, null, 2),
    )
    setFGraderJson(JSON.stringify(GRADER_PRESETS[0]!.spec, null, 2))
    setFErr(undefined)
  }

  function openEditCase(idx: number) {
    const c = cases[idx]!
    if (!draft) setDraft({ base: serverCases, cases: serverCases })
    setEditIdx(idx)
    setFId(c.id)
    setFTitle(c.title)
    setFDiff(c.difficulty ?? 'P0')
    setFTags((c.tags ?? []).join(', '))
    setFInputJson(JSON.stringify(c.input ?? {}, null, 2))
    setFGraderJson(JSON.stringify(c.grader ?? {}, null, 2))
    setFErr(undefined)
  }

  function applyCaseEdit() {
    const id = fId.trim()
    const title = fTitle.trim()
    if (!id || !title) { setFErr('用例 ID 和标题不能为空'); return }
    let parsedInput: Record<string, unknown>
    let parsedGrader: HybridGraderSpec
    try {
      const raw = JSON.parse(fInputJson)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('input 必须是 JSON 对象')
      parsedInput = raw as Record<string, unknown>
    } catch (e) { setFErr(`输入 JSON 有误：${(e as Error).message}`); return }
    try {
      const raw = JSON.parse(fGraderJson)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('grader 必须是 JSON 对象')
      parsedGrader = raw as HybridGraderSpec
    } catch (e) { setFErr(`Grader JSON 有误：${(e as Error).message}`); return }

    const duplicate = cases.some((c, i) => c.id === id && i !== editIdx)
    if (duplicate) { setFErr(`用例 ID ${id} 已存在`); return }

    const item: EvalSuiteCase = {
      ...(typeof editIdx === 'number' ? cases[editIdx] : {}),
      id,
      title,
      difficulty: fDiff,
      tags: fTags.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
      input: parsedInput,
      grader: parsedGrader,
      source: typeof editIdx === 'number' ? cases[editIdx]!.source : { kind: 'manual' },
    }
    setCases((prev) => (editIdx === 'new' ? [...prev, item] : prev.map((x, i) => (i === editIdx ? item : x))))
    setEditIdx(null)
  }

  function toggleDisabled(idx: number) {
    setCases((prev) => prev.map((c, i) => (i === idx ? { ...c, disabled: !c.disabled } : c)))
  }

  function removeCase(idx: number) {
    setCases((prev) => prev.filter((_, i) => i !== idx))
  }

  async function saveAllCases() {
    setSaving(true)
    try {
      await ds.saveEvalSuiteCases(suiteId, cases)
      setSaved({ before: q.data, cases })
      setDraft(undefined)
      toast('已保存用例集', { body: `${suiteId} 共 ${cases.length} 条用例`, tone: 'success' })
      q.reload()
      onChanged()
    } catch (e) {
      toast('保存用例集失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setSaving(false)
    }
  }

  function addBinding() {
    const defaultKind: EvalSuiteBinding['kind'] = suiteKind === 'skill' ? 'skill' : suiteKind === 'steward' ? 'steward' : suiteKind === 'node' ? 'role' : 'workflow'
    setBindings((prev) => [...prev, { kind: defaultKind, targetId: defaultKind === 'steward' ? '*' : '', mode: 'advise', minPassPowK: 0.85, maxRegressionCases: 0 }])
  }

  async function saveBindings() {
    const clean = bindings.filter((b) => b.targetId.trim()).map((b) => ({ ...b, targetId: b.targetId.trim() }))
    setSavingBind(true)
    try {
      await ds.updateEvalSuiteBindings(suiteId, clean)
      setBindingDraft(clean)
      toast('已保存变更回归绑定', { body: `共 ${clean.length} 条联动规则`, tone: 'success' })
      onChanged()
    } catch (e) {
      toast('保存绑定失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setSavingBind(false)
    }
  }

  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data) return <div className="st-wrap"><Skeleton h={140} /></div>

  const triggerCases = q.data.triggerCases ?? []

  return (
    <div className="st-wrap">
      <section className="card st-runs">
        <div className="st-sec-head">
          <h4>用例集（Dataset · {cases.length} 条）</h4>
          <div className="st-btn-row">
            <button type="button" className="btn btn-xs" disabled={saving} onClick={openNewCase}>
              <Plus /> 添加用例
            </button>
            <button type="button" className="btn btn-xs btn-primary" disabled={!dirty || saving || conflict} onClick={() => void saveAllCases()}>
              <Save /> {saving ? '保存中…' : dirty ? '保存修改' : '已同步'}
            </button>
          </div>
        </div>

        {conflict && <p className="st-hint" role="status">
          服务端用例集已更新，本地草稿仍保留。请先备份草稿，再加载新版本。
          {' '}<button type="button" className="btn btn-xs" onClick={() => setDraft(undefined)}>放弃草稿并加载新版本</button>
        </p>}

        {cases.length === 0 ? (
          <EmptyState
            title="还没有用例"
            body={triggerCases.length ? `当前技能已配置 ${triggerCases.length} 条 Trigger 触发测试（可直接点击上方「一键运行」），也可以在这里继续补充端到端能力用例。` : '点击「添加用例」手动录入，或在运行 Trace / 管家聊天中一键「沉淀为回归用例」。'}
            compact
          />
        ) : (
          <div className="sc-wrap">
            <table className="table st-table">
              <thead>
                <tr>
                  <th>状态</th>
                  <th>ID / 标题</th>
                  <th>难度 / 标签</th>
                  <th>Grader 规则</th>
                  <th className="r">操作</th>
                </tr>
              </thead>
              <tbody>
                {cases.map((c, idx) => (
                  <tr key={c.id} className={c.disabled ? 'is-disabled' : undefined}>
                    <td>
                      <button
                        type="button"
                        className={`btn btn-xs ${c.disabled ? '' : 'is-on'}`}
                        title={c.disabled ? '点击启用' : '点击停用'}
                        disabled={saving}
                        onClick={() => toggleDisabled(idx)}
                      >
                        <Power /> {c.disabled ? '已停用' : '启用'}
                      </button>
                    </td>
                    <td>
                      <div><b>{c.title}</b></div>
                      <div className="mono faint">{c.id}{c.source?.traceId ? ` · 来源 ${c.source.traceId.slice(0, 14)}` : ''}</div>
                    </td>
                    <td>
                      <span className="st-tag-pill mono">{c.difficulty ?? 'P0'}</span>{' '}
                      {(c.tags ?? []).map((t) => <span key={t} className="st-tag-pill">#{t}</span>)}
                    </td>
                    <td className="mono faint">{graderSummary(c.grader)}</td>
                    <td className="r">
                      <div className="st-btn-row is-right">
                        <button type="button" className="btn btn-xs btn-ghost" title="编辑" disabled={saving} onClick={() => openEditCase(idx)}><Edit3 /></button>
                        <button type="button" className="btn btn-xs btn-ghost" title="删除" disabled={saving} onClick={() => removeCase(idx)}><Trash2 /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {triggerCases.length > 0 && (
          <div className="st-trigger-sec">
            <h5>技能触发测试集（skills/.../evals/triggers.jsonl · {triggerCases.length} 条）</h5>
            <div className="st-tags">
              {triggerCases.map((tc) => (
                <span key={tc.id} className={`st-tag-pill ${tc.shouldTrigger ? 'is-pos' : 'is-neg'}`}>
                  {tc.shouldTrigger ? '应触发' : '不触发'}：{tc.query}
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="card st-runs">
        <div className="st-sec-head">
          <h4><Link2 /> 变更回归联动与发布门禁</h4>
          <div className="st-btn-row">
            <button type="button" className="btn btn-xs" onClick={addBinding}><Plus /> 添加联动规则</button>
            <button type="button" className="btn btn-xs btn-primary" disabled={savingBind} onClick={() => void saveBindings()}>
              <Save /> {savingBind ? '保存中…' : '保存联动'}
            </button>
          </div>
        </div>
        <p className="faint st-hint" style={{ margin: 0 }}>
          修改匹配的 Skill、Workflow、Role 或批准变更提案后，系统会记录变更事件；设为「自动跑回归」时会在后台自动触发本套件并按门禁判定红/绿。
        </p>

        {bindings.length === 0 ? (
          <p className="faint">暂未显式配置联动规则（同名技能/工作流仍会按命名约定自动提醒）。</p>
        ) : (
          <div className="st-bind-list">
            {bindings.map((b, i) => (
              <div key={i} className="st-bind-row">
                <SelectMenu ariaLabel="绑定对象类型" value={b.kind} fullWidth onChange={nextValue => setBindings((prev) => prev.map((x, j) => (j === i ? { ...x, kind: nextValue as EvalSuiteBinding['kind'] } : x)))}
                  options={[
                    { value: 'skill', label: '技能 (Skill)' },
                    { value: 'workflow', label: '流水线 (Workflow)' },
                    { value: 'role', label: '角色档案 (Role)' },
                    { value: 'steward', label: '管家 / 总管 (Steward)' },
                  ]} />
                <input
                  className="input mono"
                  placeholder="目标 ID 或 *"
                  value={b.targetId}
                  onChange={(e) => setBindings((prev) => prev.map((x, j) => (j === i ? { ...x, targetId: e.target.value } : x)))}
                />
                <SelectMenu ariaLabel="运行方式" value={b.mode ?? 'advise'} fullWidth onChange={nextValue => setBindings((prev) => prev.map((x, j) => (j === i ? { ...x, mode: nextValue as 'advise' | 'auto_run' } : x)))}
                  options={[{ value: 'advise', label: '仅提醒（一键跑）' }, { value: 'auto_run', label: '保存后自动跑回归' }]} />
                <label className="st-bind-num faint">
                  Pass^k≥
                  <input
                    className="input mono"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={b.minPassPowK ?? ''}
                    placeholder="0.85"
                    onChange={(e) => setBindings((prev) => prev.map((x, j) => (j === i ? { ...x, minPassPowK: e.target.value === '' ? undefined : Number(e.target.value) } : x)))}
                  />
                </label>
                <button type="button" className="btn btn-xs btn-ghost" title="删除规则" onClick={() => setBindings((prev) => prev.filter((_, j) => j !== i))}>
                  <Trash2 />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <Dialog
        open={editIdx !== null}
        onClose={closeCase}
        title={editIdx === 'new' ? '新增评测用例' : '编辑评测用例'}
        size="lg"
        footer={
          <>
            <button type="button" className="btn" onClick={closeCase}>取消</button>
            <button type="button" className="btn btn-primary" onClick={applyCaseEdit}>确认（需点保存生效）</button>
          </>
        }
      >
        <div className="st-form">
          {fErr && <p className="sc-bad" role="alert">{fErr}</p>}
          <div className="st-form-grid">
            <label>
              <span className="field-label">用例 ID</span>
              <input className="input mono" value={fId} onChange={(e) => setFId(e.target.value)} />
            </label>
            <label>
              <span className="field-label">难度</span>
              <SelectMenu ariaLabel="难度" value={fDiff} fullWidth onChange={nextValue => setFDiff(nextValue as EvalCaseDifficulty)}
                options={[
                  { value: 'P0', label: 'P0 核心' },
                  { value: 'P1', label: 'P1 常规' },
                  { value: 'edge', label: 'edge 边界' },
                  { value: 'adversarial', label: 'adversarial 对抗' },
                ]} />
            </label>
          </div>
          <label>
            <span className="field-label">标题</span>
            <input className="input" value={fTitle} onChange={(e) => setFTitle(e.target.value)} placeholder="简述该用例验证的场景" />
          </label>
          <label>
            <span className="field-label">标签（逗号分隔）</span>
            <input className="input" value={fTags} onChange={(e) => setFTags(e.target.value)} placeholder="p0, regression" />
          </label>
          <label>
            <span className="field-label">输入参数（JSON）</span>
            <textarea className="textarea mono" rows={4} spellCheck={false} value={fInputJson} onChange={(e) => setFInputJson(e.target.value)} />
          </label>
          <label>
            <span className="field-label">三层混合 Grader 规则（JSON）</span>
            <div className="st-tags" style={{ marginBottom: 6 }}>
              {GRADER_PRESETS.map((p) => (
                <button key={p.label} type="button" className="btn btn-xs" onClick={() => setFGraderJson(JSON.stringify(p.spec, null, 2))}>
                  模板：{p.label}
                </button>
              ))}
            </div>
            <textarea className="textarea mono" rows={6} spellCheck={false} value={fGraderJson} onChange={(e) => setFGraderJson(e.target.value)} />
          </label>
        </div>
      </Dialog>
    </div>
  )
}
