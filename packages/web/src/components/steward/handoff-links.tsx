import { useEffect } from 'react'
import { useAsync } from '../../api'
import { Link } from '../../lib/router'
import { spacePath } from '../../lib/space'
import { reqStatusMeta, runStatusMeta } from '../../lib/status'
import type { HandoffLink } from './handoff'

export function HandoffLinks({ links }: { links: HandoffLink[] }) {
  if (!links.length) return null
  return (
    <div className="stw-handoff-links" aria-label="我的交接记录">
      {links.map((item) => item.to
        ? <Link key={item.to} to={`/personal?thread=${encodeURIComponent(item.to)}`}>查看续接会话</Link>
        : item.space && item.requirement && <SpaceReceipt key={`${item.space}/${item.requirement}`} space={item.space} id={item.requirement} />)}
    </div>
  )
}

function SpaceReceipt({ space, id }: { space: string; id: string }) {
  const req = useAsync((ds) => ds.forSpace(space).requirementRuns(id), [space, id])
  const r = req.data
  useEffect(() => {
    if (r?.status !== 'active' && r?.status !== 'blocked' && r?.status !== 'draft') return
    const refresh = () => { if (!document.hidden) req.reload() }
    window.addEventListener('focus', refresh)
    const timer = r.status === 'active' ? window.setTimeout(refresh, 20_000) : undefined
    return () => {
      window.removeEventListener('focus', refresh)
      window.clearTimeout(timer)
    }
  }, [r, space, id])
  const runId = r?.primaryRunId ?? r?.latestRunId
  const run = r?.runs.find((item) => item.runId === runId)
  if (req.error && !r) return <span className="faint">暂时无法读取交接状态 <button type="button" className="btn btn-ghost btn-sm" onClick={req.reload}>重试</button></span>
  return (
    <span>
      <Link to={spacePath(space, `/req/${encodeURIComponent(id)}`)}>{space} / {id}{r && ` · ${r.title} · ${reqStatusMeta(r).label}`}</Link>
      {r?.pendingAttention ? <> · <Link to={spacePath(space, `/req/${encodeURIComponent(id)}`)}>{r.pendingAttention} 项待处理</Link></> : null}
      {runId && <> · <Link to={spacePath(space, `/run/${encodeURIComponent(runId)}`)}>{run ? `${runStatusMeta(run.status, run.interrupted).label} · 查看运行` : '查看运行'}</Link></>}
    </span>
  )
}
