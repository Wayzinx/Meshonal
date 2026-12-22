import type { CSSProperties } from 'react'
import type { ReleaseDecision, RequirementDetailWithGoal } from '@meshonal/core'
import { releaseLabel } from '@meshonal/core/outcome'
import { StatusDot } from '../../components/ui'
import { fmtDateTime, fmtRelative } from '../../lib/format'
import { LinkedText } from '../../lib/linked-text'
import { Link } from '../../lib/router'
import { toneVar } from '../../lib/status'
import { releaseTone } from './outcome-bar'

/** 准出结论：流程给出的能不能上线，来自最终阶段的判定文件或人工签字；这里只展示，不能在页面上改。 */
export function ReleaseCard({ r }: { r: RequirementDetailWithGoal }) {
  const { release, flow } = r.outcome
  const tone = releaseTone(release)
  return (
    <section className="card acc-card" id="release" style={{ '--tone': toneVar(tone) } as CSSProperties}>
      <h3 className="card-title">准出结论</h3>
      <p className="acc-verdict"><StatusDot tone={tone} />{releaseLabel(release)}</p>
      {release ? (
        <>
          {release.blockers?.length ? (
            <ul className="acc-blockers">{release.blockers.map((item) => <li key={item}><LinkedText>{item}</LinkedText></li>)}</ul>
          ) : release.reason && <p className="acc-reason"><LinkedText>{release.reason}</LinkedText></p>}
          <p className="faint acc-source">
            <Source release={release} id={r.id} /> · <span title={fmtDateTime(release.at)}>{fmtRelative(release.at)}</span>
          </p>
        </>
      ) : (
        <p className="acc-reason">{flow === 'finished' ? '这条流程跑完了，但没有产出准出判定，也没有人在最终阶段签字。' : '流程跑完后，最终阶段的判定或签字会显示在这里。'}</p>
      )}
    </section>
  )
}

function Source({ release, id }: { release: ReleaseDecision; id: string }) {
  if (release.source === 'artifact' && release.path)
    return <Link className="mono" to={`/req/${encodeURIComponent(id)}?tab=artifacts&path=${encodeURIComponent(release.path)}${release.version ? `&v=${release.version}` : ''}`}>{release.path}</Link>
  return release.runId && release.nodeId ? <Link to={`/run/${release.runId}?node=${encodeURIComponent(release.nodeId)}`}>最终阶段的人工签字</Link> : <>人工签字</>
}
