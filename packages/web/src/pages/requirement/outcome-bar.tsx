import type { CSSProperties, ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import type { ReleaseDecision, RequirementDetailWithGoal, RequirementFlow, RequirementOutcome } from '@meshonal/core'
import { FLOW_LABEL, acceptanceLabel, basisLabel, basisWarning, releaseLabel } from '@meshonal/core/outcome'
import { StageRail } from '../../components/stage-rail'
import { StatusDot } from '../../components/ui'
import { Link, navigate, setQuery } from '../../lib/router'
import type { Tone } from '../../lib/status'
import { StartRunButton } from './header-actions'
import { cancelledRunOf } from './termination'
import './outcome-bar.css'

export const FLOW_TONE: Record<RequirementFlow, Tone> = { none: 'pending', running: 'running', waiting: 'waiting', interrupted: 'waiting', blocked: 'failed', finished: 'success' }
/** 写着「准出」但依据站不住（自己给自己判、没引用结果、测完又改了代码）时不给绿色。 */
export const releaseTone = (release: ReleaseDecision | undefined): Tone =>
  !release ? 'pending' : release.verdict === 'blocked' ? 'failed' : release.verdict === 'conditional' || basisWarning(release) ? 'waiting' : 'success'
export const acceptanceTone = ({ status }: RequirementOutcome['acceptance']): Tone => (status === 'accepted' ? 'success' : status === 'ready' ? 'waiting' : 'pending')

/**
 * 流程、验收、准出三个结论并排（docs/design/48 §1）：跑完不等于验收，验收也不等于能上线，所以不合成一个状态。
 * 每格一句结论加一个去处理的入口；"卡在哪"只在流程这一格说。
 */
export function OutcomeBar({ r, mainRunId, onChanged }: { r: RequirementDetailWithGoal; mainRunId?: string; onChanged: () => void }) {
  const { flow, acceptance, release } = r.outcome
  const cancelled = cancelledRunOf(r)
  const stuck = r.outcome.stuck
  const node = r.current ?? (stuck?.nodeId ? { runId: stuck.runId, nodeId: stuck.nodeId, title: stuck.title ?? stuck.nodeId, status: 'failed' as const } : undefined)
  const toAcceptance = () => setQuery({ tab: 'acceptance' })
  return (
    <section className="card outcome-bar" aria-label="需求进度与结论">
      <div className="outcome-cell outcome-flow">
        <Head label="流程" tone={cancelled ? 'skipped' : FLOW_TONE[flow]} pulse={flow === 'running'} value={cancelled ? '已取消' : FLOW_LABEL[flow]}>
          {node && flow !== 'finished' && (
            <Link className="outcome-at truncate" to={`/run/${node.runId}?node=${encodeURIComponent(node.nodeId)}`}>
              {flow === 'blocked' ? '卡在 ' : ''}{node.title}
            </Link>
          )}
          <span className="spacer" />
          {cancelled || flow === 'none' && r.status !== 'archived'
            ? <StartRunButton r={r} onChanged={onChanged} label={cancelled ? '重新启动' : '启动主流程'} />
            : mainRunId && <Link className="outcome-go" to={`/run/${mainRunId}`}>{flow === 'interrupted' ? '去继续运行' : flow === 'blocked' ? '看原因' : '看运行'}<ArrowRight aria-hidden /></Link>}
        </Head>
        <StageRail size="sm" stageHint="点击去运行页" stages={mainRunId ? r.stages : []} current={node} empty={mainRunId ? '这个流程没有划分阶段' : '还没启动主流程，也可以在对话里让 Lead 安排'}
          onStage={mainRunId ? (stage) => navigate(`/run/${mainRunId}?stage=${encodeURIComponent(stage)}`) : undefined} />
      </div>
      <button type="button" className="outcome-cell outcome-link" onClick={toAcceptance}>
        <Head label="验收" tone={acceptanceTone(acceptance)} value={acceptanceLabel(acceptance)} />
        {acceptance.total > 0 && acceptance.status !== 'accepted' && (
          <span className="meter" data-tone={acceptance.met === acceptance.total ? 'success' : 'running'} style={{ '--meter': acceptance.met / acceptance.total } as CSSProperties}><span className="meter-fill" /></span>
        )}
        <span className="outcome-note">{acceptanceNote(r)}</span>
      </button>
      <button type="button" className="outcome-cell outcome-link" onClick={toAcceptance}>
        <Head label="准出" tone={releaseTone(release)} value={releaseLabel(release)} />
        <span className="outcome-note">{releaseNote(release, flow)}</span>
      </button>
    </section>
  )
}

function releaseNote(release: ReleaseDecision | undefined, flow: RequirementFlow): string {
  if (!release) return flow === 'finished' ? '这条流程没有给出结论' : '流程跑完后给出'
  if (release.blockers?.length) return `${release.blockers.length} 项阻塞`
  return basisWarning(release) ?? release.reason ?? (release.basis ? basisLabel(release.basis) : '没有写原因')
}

function acceptanceNote(r: RequirementDetailWithGoal): string {
  const { flow, acceptance } = r.outcome
  if (acceptance.status === 'accepted') return acceptance.by ? `${acceptance.by} 验收` : '已由人确认'
  if (acceptance.status === 'none') return flow === 'finished' ? '看过成品后直接确认' : '补上标准，验收才有依据'
  return acceptance.met === acceptance.total ? '证据齐了，等你确认' : `还差 ${acceptance.total - acceptance.met} 项证据`
}

function Head({ label, tone, pulse, value, children }: { label: string; tone: Tone; pulse?: boolean; value: string; children?: ReactNode }) {
  return (
    <span className="outcome-head">
      <span className="outcome-label">{label}</span>
      <StatusDot tone={tone} pulse={pulse} />
      <b>{value}</b>
      {children}
    </span>
  )
}
