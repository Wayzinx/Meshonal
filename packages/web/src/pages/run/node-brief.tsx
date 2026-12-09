import { useEffect, useRef, useState } from 'react'
import { CheckCheck, LoaderCircle, MessagesSquare, MessageSquareText, ScrollText, TriangleAlert } from 'lucide-react'
import type { GraphNode, NodeDetail } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { toast } from '../../components/ui'
import { summaryLine } from '../../lib/format'
import { prefersReducedMotion } from '../../lib/motion'
import { navigate, setQuery } from '../../lib/router'

/**
 * 节点抽屉头部的"目标 / 小结"两行与操作：执行详情（跳 Trace）、告诉 Lead 怎么改（跳需求群并预填）、
 * 确认通过（只在这个节点有待审批时出现；审批对象已有新版本时提示过期）。
 */
export function NodeBrief({ d, graphNode, runId, requirementId, title, liveTick }: { d?: NodeDetail; graphNode?: GraphNode; runId: string; requirementId: string; title: string; liveTick: number }) {
  const ds = useSource()
  const nodeId = d?.state.id ?? graphNode?.id
  const goal = d?.goal ?? graphNode?.goal
  const summary = d?.summary ?? d?.state.summary ?? graphNode?.summary
  const waiting = (d?.state.status ?? graphNode?.status) === 'waiting_human'
  const att = useAsync((s) => (waiting ? s.attention(true) : Promise.resolve([])), [runId, nodeId, waiting, liveTick])
  const pending = att.data?.find((a) => a.runId === runId && a.nodeId === nodeId && !a.answeredAt && a.form === 'approve')
  const kind = d?.kind ?? graphNode?.kind
  const hasSession = kind === 'agent' || ((kind === 'review' || kind === 'judge') && (Boolean(d?.state.sessionRef) || Boolean(d?.events.some((e) => e.type === 'harness.message'))))
  const [busy, setBusy] = useState(false)
  const [approved, setApproved] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    setApproved(false)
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

  const tellLead = () => {
    const text = `@lead 关于「${title}」（${nodeId}）：`
    navigate(`/req/${encodeURIComponent(requirementId)}?tab=chat&compose=${encodeURIComponent(text)}`)
  }

  const approve = async () => {
    if (!pending || busy || approved) return
    setBusy(true)
    try {
      await ds.answer(pending.requestId, { decision: 'approve' })
      setApproved(true)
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
        {hasSession && (
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setQuery({ dtab: 'session' })} title="打开该节点执行者的会话，查看或继续对话">
            <MessagesSquare />
            打开会话
          </button>
        )}
        <button type="button" className="btn btn-sm" onClick={() => setQuery({ dtab: 'trace' })}>
          <ScrollText />
          执行详情
        </button>
        <button type="button" className="btn btn-sm" onClick={tellLead} title="跳到需求群，输入框里预填这个节点">
          <MessageSquareText />
          告诉 Lead 怎么改
        </button>
        {approved ? (
          <span className="node-brief-approved settle-stamp" role="status">
            <svg className="node-brief-check settle-icon-draw" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M3.2 8.4L6.5 11.6L12.8 4.8" pathLength={1} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            已确认通过
          </span>
        ) : (
          pending && (
            <>
              {pending.stale && (
                <span className="node-brief-stale" title={pending.boundTo?.map((r) => `${r.path}@v${r.version}`).join(', ')}>
                  <TriangleAlert aria-hidden />
                  审批对象已更新
                </span>
              )}
              <button type="button" className="btn btn-sm btn-primary" onClick={approve} disabled={busy} aria-busy={busy} title={summaryLine(pending.ask, 200)}>
                {busy ? <LoaderCircle className="spin" aria-hidden /> : <CheckCheck />}
                确认通过
              </button>
            </>
          )
        )}
      </div>
    </div>
  )
}
