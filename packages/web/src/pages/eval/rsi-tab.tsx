import { useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  Cpu,
  Flame,
  Play,
  RefreshCcw,
  ShieldCheck,
  TrendingUp,
  Wrench,
  Zap,
} from 'lucide-react'
import type { RsiQuickActionKind, RsiTargetCategory } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { askSteward } from '../../lib/ui-store'
import { EmptyState, ErrorState, Segmented, Skeleton, toast } from '../../components/ui'
import { fmtDuration, fmtRelative } from '../../lib/format'
import { Link } from '../../lib/router'
import './rsi-tab.css'

type CatFilter = 'all' | RsiTargetCategory

const CAT_LABEL: Record<RsiTargetCategory, string> = {
  framework: '框架与持续推进',
  routing: 'Harness 路由',
  workflow: '流程与卡点',
  skill: 'Skill 技能',
  knowledge: '知识库',
  guardrail: '守卫与经验',
}

export function RsiTab() {
  const ds = useSource()
  const q = useAsync((s) => s.rsiReport(), [])
  const [cat, setCat] = useState<CatFilter>('all')
  const [busy, setBusy] = useState<string | null>(null)

  async function runAction(kind: RsiQuickActionKind, label: string) {
    setBusy(kind)
    try {
      const res = await ds.runRsiAction(kind)
      toast(`已完成：${label}`, { body: res.record.summary, tone: 'success' })
      invalidate()
      q.reload()
    } catch (e) {
      toast(`执行失败：${label}`, { body: (e as Error).message, tone: 'failed' })
    } finally {
      setBusy(null)
    }
  }

  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data) {
    return (
      <div className="rsi-wrap">
        <Skeleton h={92} />
        <Skeleton h={140} />
      </div>
    )
  }

  const snap = q.data
  const m = snap.metrics
  const findings = cat === 'all' ? snap.findings : snap.findings.filter((f) => f.category === cat)
  const scoreTone = snap.healthScore >= 85 ? 'ok' : snap.healthScore >= 65 ? 'warn' : 'fail'

  return (
    <div className="rsi-wrap">
      {/* 顶部总览与一键软层进化 */}
      <section className="card rsi-hero">
        <div className="rsi-hero-top">
          <div className={`rsi-score is-${scoreTone}`}>
            <span className="rsi-score-num mono num">{snap.healthScore}</span>
            <span className="rsi-score-label">RSI 健康分</span>
          </div>
          <div className="rsi-kpis">
            <div className="rsi-kpi">
              <span className="faint">分析运行</span>
              <b className="mono num">{snap.runsAnalyzed} / {m.totalRuns}</b>
            </div>
            <div className="rsi-kpi">
              <span className="faint">平均执行 / 等待</span>
              <b className="mono num">{fmtDuration(m.avgActiveMs)} / {fmtDuration(m.avgWaitMs)}</b>
            </div>
            <div className="rsi-kpi">
              <span className="faint">Harness 切换</span>
              <b className={`mono num${m.fallbackTotal > 0 ? ' is-warn' : ''}`}>{m.fallbackTotal}</b>
            </div>
            <div className="rsi-kpi">
              <span className="faint">空转 / 重复失败</span>
              <b className={`mono num${m.hollowRuns + m.repeatedFailures > 0 ? ' is-fail' : ''}`}>{m.hollowRuns} / {m.repeatedFailures}</b>
            </div>
            <div className="rsi-kpi">
              <span className="faint">本地 Skill / 知识文档</span>
              <b className="mono num">{m.skillCount} / {m.knowledgeDocCount}</b>
            </div>
            <div className="rsi-kpi">
              <span className="faint">经验库（启用/试用）</span>
              <b className="mono num">{m.lessonsActive} / {m.lessonsTentative}</b>
            </div>
          </div>
        </div>
        <div className="rsi-quick-bar">
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => runAction('harvest_lessons', '提炼卡点经验')}>
            <TrendingUp />
            {busy === 'harvest_lessons' ? '提炼中…' : '一键提炼卡点经验'}
          </button>
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => runAction('seed_kb_from_decisions', '沉淀人工决策到知识库')}>
            <BookOpen />
            {busy === 'seed_kb_from_decisions' ? '沉淀中…' : '沉淀决策到知识库'}
          </button>
          <button type="button" className="btn btn-sm" disabled={busy !== null} title="只动从没设置过的需求，人停过的不碰；单个需求在它的「对话」里开关" onClick={() => runAction('enable_goal_drive', '开启持续推进')}>
            <Play />
            {busy === 'enable_goal_drive' ? '开启中…' : '给进行中的需求开启持续推进'}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => askSteward('请调用 rsi_report 诊断当前空间的全部卡点（框架、路由、流程、Skill、知识库、守卫），并针对最严重的 2 项给出带差异预览的优化提案。')}
          >
            <Zap />
            让总管发起一轮 RSI 进化提案
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm btn-ghost" onClick={q.reload}>
            <RefreshCcw />
            重新扫描
          </button>
        </div>
      </section>

      {/* Harness 实时健康与熔断状态 */}
      {snap.harnessHealth.length > 0 && (
        <section className="card rsi-section">
          <div className="rsi-sec-head">
            <h3>
              <Cpu /> Harness 健康与熔断状态
            </h3>
            <button type="button" className="btn btn-xs" disabled={busy !== null} onClick={() => runAction('reset_harness_circuits', '重置 Harness 熔断')}>
              重置全部熔断
            </button>
          </div>
          <div className="rsi-harness-grid">
            {snap.harnessHealth.map((h) => (
              <div key={h.key} className={`rsi-h-card${h.state === 'open' ? ' is-open' : ''}`}>
                <div className="rsi-h-top">
                  <b className="mono">{h.harness}</b>
                  {h.model && <span className="faint mono">{h.model}</span>}
                  <span className={`rsi-badge ${h.state === 'open' ? 'fail' : 'ok'}`}>
                    {h.state === 'open' ? '熔断中' : '健康'}
                  </span>
                </div>
                <div className="rsi-h-meta mono num">
                  成功 {h.totalSuccesses} · 失败 {h.totalFailures}
                  {h.lastKind && ` · 最近：${h.lastKind}`}
                </div>
                {h.openUntil && <div className="rsi-h-err">冷却至 {fmtRelative(h.openUntil)}</div>}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 六维卡点发现与优化动作 */}
      <section className="card rsi-section">
        <div className="rsi-sec-head">
          <h3>
            <Flame /> 卡点挖掘与自我优化建议 ({findings.length})
          </h3>
          <Segmented<CatFilter>
            size="sm"
            value={cat}
            onChange={setCat}
            options={[
              { value: 'all', label: `全部 ${snap.findings.length}` },
              { value: 'routing', label: '路由' },
              { value: 'workflow', label: '流程' },
              { value: 'skill', label: 'Skill' },
              { value: 'knowledge', label: '知识库' },
              { value: 'guardrail', label: '守卫/经验' },
              { value: 'framework', label: '框架推进' },
            ]}
          />
        </div>
        {findings.length === 0 ? (
          <EmptyState compact icon={CheckCircle2} title="当前维度没有发现明显卡点" body="继续运行更多需求后，系统会自动汇总耗时、切换、空转、退化与知识缺口。" />
        ) : (
          <div className="rsi-findings">
            {findings.map((f) => (
              <article key={f.id} className={`rsi-finding is-${f.severity}`}>
                <div className="rsi-f-head">
                  <span className={`rsi-badge ${f.severity === 'critical' ? 'fail' : f.severity === 'warn' ? 'warn' : 'info'}`}>
                    {CAT_LABEL[f.category]}
                  </span>
                  <b>{f.title}</b>
                  {f.metric && <span className="rsi-f-metric mono num">{f.metric}</span>}
                </div>
                <p className="rsi-f-ev">
                  <AlertTriangle /> {f.evidence}
                </p>
                <p className="rsi-f-rec">
                  <ShieldCheck /> <b>优化方案：</b>
                  {f.recommendation}
                </p>
                <div className="rsi-f-foot">
                  {f.affectedRuns.length > 0 && (
                    <div className="rsi-f-links">
                      <span className="faint">受影响运行：</span>
                      {f.affectedRuns.slice(0, 3).map((rid) => (
                        <Link key={rid} to={`/run/${rid}?view=trace`} className="mono rsi-run-link">
                          {rid.slice(-10)}
                          <ArrowUpRight />
                        </Link>
                      ))}
                    </div>
                  )}
                  <span style={{ flex: 1 }} />
                  {f.action && (
                    <button type="button" className="btn btn-xs btn-primary" disabled={busy !== null} onClick={() => runAction(f.action!.kind, f.action!.label)}>
                      <Wrench />
                      {busy === f.action.kind ? '执行中…' : f.action.label}
                    </button>
                  )}
                  <button type="button" className="btn btn-xs" onClick={() => askSteward(f.stewardPrompt)}>
                    <Zap />
                    让总管出 Diff 提案
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 进化历史记录 */}
      {snap.history.length > 0 && (
        <section className="card rsi-section">
          <div className="rsi-sec-head">
            <h3>自我进化审计记录 ({snap.history.length})</h3>
          </div>
          <div className="rsi-history">
            {snap.history.slice(0, 12).map((h) => (
              <div key={h.id} className="rsi-hist-row">
                <span className="rsi-badge info">{CAT_LABEL[h.category]}</span>
                <b>{h.title}</b>
                <span className="faint truncate">{h.summary}</span>
                {h.beforeScore !== undefined && <span className="mono faint num">操作前分 {h.beforeScore}</span>}
                <span className="mono faint">{fmtRelative(h.at)}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
