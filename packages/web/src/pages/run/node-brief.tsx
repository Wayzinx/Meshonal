import { useEffect, useRef, useState } from 'react'
import { CheckCheck, LoaderCircle, MessagesSquare, ScrollText, TriangleAlert } from 'lucide-react'
import type { GraphNode, NodeDetail } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { BeeGlyph } from '../../components/identity'
import { toast } from '../../components/ui'
import { summaryLine } from '../../lib/format'
import { prefersReducedMotion } from '../../lib/motion'
import { Link, setQuery } from '../../lib/router'
import { askSteward } from '../../lib/ui-store'
import { attentionHref, nodeAttention } from '../attention-target.js'

/**
 * 节点抽屉头部的"目标 / 小结"两行与操作：问总管（由它转给这个节点或 Lead，docs/design/46 §10）、打开会话（自己接手）、
 * 执行详情（跳 Trace）、确认通过（只在这个节点有待审批时出现；审批对象已有新版本时提示过期）。
 */
export function NodeBrief({ d, graphNode, runId, title, liveTick }: { d?: NodeDetail; graphNode?: GraphNode; runId: string; title: string; liveTick: number }) {
  const ds = useSource()
  const nodeId = d?.state.id ?? graphNode?.id
  const goal = d?.goal ?? graphNode?.goal
  const summary = d?.summary ?? d?.state.summary ?? graphNode?.summary
  const state = d?.state.status ?? graphNode?.status
  const waiting = state === 'waiting_human' || state === 'blocked' || state === 'failed'
  const att = useAsync((s) => (waiting ? s.attention(true) : Promise.resolve([])), [runId, nodeId, waiting, liveTick])
  const { requests, pending } = nodeAttention(waiting ? att.data : undefined, runId, nodeId)
  const kind = d?.kind ?? graphNode?.kind
  const hasSession = kind === 'agent' || ((kind === 'review' || kind === 'judge') && (Boolean(d?.state.sessionRef) || Boolean(d?.events.some((e) => e.type === 'harness.message'))))
  const [busy, setBusy] = useState(false)
  const [approvedId, setApprovedId] = useState<string>()
  const approved = Boolean(approvedId && (requests.length === 0 || pending?.requestId === approvedId))
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    setApprovedId(undefined)
    if (timerRef.current) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }, [runId, nodeId])

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current)
    }
  }, [])

  if (!nodeId) return null

  const ask = () => askSteward(
    state === 'failed' || state === 'blocked' ? `${title} 为什么${state === 'failed' ? '失败' : '卡住'}了？该怎么处理？`
      : state === 'succeeded' && hasSession ? `帮我问问「${title}」：`
      : `${title} 现在怎么样了？`,
    [{ type: 'node', id: nodeId, parent: runId, label: title }, { type: 'run', id: runId, label: runId }],
  )

  const approve = async () => {
    if (!pending || pending.form !== 'approve' || pending.stale || busy || approved) return
    setBusy(true)
    try {
      await ds.answer(pending.requestId, { decision: 'approve' })
      setApprovedId(pending.requestId)
      toast('已确认通过', { body: <span className="mono">{nodeId}</span>, tone: 'success' })
      timerRef.current = window.setTimeout(() => {
        invalidate()
      }, prefersReducedMotion() ? 100 : 480)
    } catch (e) {
      toast('确认失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="node-brief">
      {(goal || summary) && (
        <dl className="node-brief-lines">
          {goal && (
            <>
              <dt>目标</dt>
              <dd title={goal}>{goal}</dd>
            </>
          )}
          {summary && (
            <>
              <dt>小结</dt>
              <dd title={summary}>{summary}</dd>
            </>
          )}
        </dl>
      )}
      <div className="node-brief-actions">
        {requests.map((request) => request.form === 'approve' && pending ? null : (
          <Link key={request.requestId} to={attentionHref(request.requestId)} className={pending ? 'btn btn-sm btn-primary' : 'btn btn-sm node-brief-request'} title={request.ask}>
            {request.kind === 'retry' ? '去裁决' : request.form === 'answer' ? '去回答' : request.form === 'approve' ? '去审批' : '处理待办'}
            {requests.length > 1 && ` · ${summaryLine(request.ask, 24)}`}
          </Link>
        ))}
        <button type="button" className={`btn btn-sm${requests.length ? '' : ' btn-primary'}`} onClick={ask} title="问它为什么这么做，或者说要怎么改。总管会转给这个节点或 Lead，回复带回来">
          <BeeGlyph />
          问总管
        </button>
        {hasSession && (
          <button type="button" className="btn btn-sm" onClick={() => setQuery({ dtab: 'session' })} title="想自己接手时用：和这个节点的执行者直接对话">
            <MessagesSquare />
            打开会话
          </button>
        )}
        <button type="button" className="btn btn-sm" onClick={() => setQuery({ dtab: 'trace' })}>
          <ScrollText />
          执行详情
        </button>
        {approved ? (
          <span className="node-brief-approved settle-stamp" role="status">
            <svg className="node-brief-check settle-icon-draw" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M3.2 8.4L6.5 11.6L12.8 4.8" pathLength={1} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            已确认通过
          </span>
        ) : (
          pending?.form === 'approve' && (
            pending.stale ? (
              <Link to={attentionHref(pending.requestId)} className="btn btn-sm">
                <TriangleAlert aria-hidden />
                核对新版审批
              </Link>
            ) : (
              <button type="button" className="btn btn-sm btn-primary" onClick={approve} disabled={busy} aria-busy={busy} title={summaryLine(pending.ask, 200)}>
                {busy ? <LoaderCircle className="spin" aria-hidden /> : <CheckCheck />}
                确认通过
              </button>
            )
          )
        )}
      </div>
    </div>
  )
}
