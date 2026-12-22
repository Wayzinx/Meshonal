import { useState, type CSSProperties } from 'react'
import { Copy, TriangleAlert } from 'lucide-react'
import type { ReleaseBasis, ReleaseDecision, RequirementDetailWithGoal } from '@meshonal/core'
import { basisLabel, basisWarning, originLabel, releaseLabel } from '@meshonal/core/outcome'
import { useSource } from '../../api'
import { StatusDot, toast } from '../../components/ui'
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
          {release.basis && <Basis basis={release.basis} warning={basisWarning(release)} id={r.id} />}
          <p className="faint acc-source">
            <Source release={release} id={r.id} /> · <span title={fmtDateTime(release.at)}>{fmtRelative(release.at)}</span>
          </p>
          {release.runId && canReceipt(release) && <CopyReceipt runId={release.runId} />}
        </>
      ) : (
        <p className="acc-reason">{flow === 'finished' ? '这条流程跑完了，但没有产出准出判定，也没有人在最终阶段签字。' : '流程跑完后，最终阶段的判定或签字会显示在这里。'}</p>
      )}
    </section>
  )
}

/** 平台执行过、记了被测提交、之后没再改代码，才谈得上回执；其余条件由服务端核对。 */
const canReceipt = ({ verdict, basis }: ReleaseDecision) => verdict !== 'blocked' && basis?.level === 'platform' && !basis.stale && basis.evidence.some((item) => item.tested)

function CopyReceipt({ runId }: { runId: string }) {
  const source = useSource()
  const [busy, setBusy] = useState(false)
  const copy = async () => {
    setBusy(true)
    try {
      await navigator.clipboard.writeText((await source.runReceipt(runId)).markdown)
      toast('回执已复制', { body: '贴到 MR 描述或 Meego 里，别人用 meshonal receipt verify 可以核对。', tone: 'success' })
    } catch (error) { toast('回执没有复制成功', { body: (error as Error).message, tone: 'failed' }) }
    finally { setBusy(false) }
  }
  return <div><button type="button" className="btn btn-sm" disabled={busy} onClick={() => void copy()}><Copy aria-hidden />复制回执</button></div>
}

const artifactHref = (id: string, path: string, version?: number) => `/req/${encodeURIComponent(id)}?tab=artifacts&path=${encodeURIComponent(path)}${version ? `&v=${version}` : ''}`

/** 结论站在什么上面：平台按产物记录算出来的，不是给结论的人自己写的。 */
function Basis({ basis, warning, id }: { basis: ReleaseBasis; warning?: string; id: string }) {
  return (
    <div className="acc-basis">
      <p><b>依据</b>{basisLabel(basis)}</p>
      {warning && <p className="acc-basis-warn"><TriangleAlert aria-hidden />{warning}</p>}
      {basis.gateEdits && <p className={basis.gateEdits.strong ? 'acc-basis-warn' : 'faint'}>{basis.gateEdits.strong > 0 && <TriangleAlert aria-hidden />}改动扫描：{basis.gateEdits.text}</p>}
      {basis.evidence.length > 0 && (
        <ul>
          {basis.evidence.map((item) => (
            <li key={item.path}><Link className="mono" to={artifactHref(id, item.path, item.version)}>{item.path}</Link> <span className="faint">{originLabel(item)}</span></li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Source({ release, id }: { release: ReleaseDecision; id: string }) {
  if (release.source === 'artifact' && release.path) return <Link className="mono" to={artifactHref(id, release.path, release.version)}>{release.path}</Link>
  return release.runId && release.nodeId ? <Link to={`/run/${release.runId}?node=${encodeURIComponent(release.nodeId)}`}>最终阶段的人工签字</Link> : <>人工签字</>
}
