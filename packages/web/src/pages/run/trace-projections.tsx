import { useState } from 'react'
import { Brain, Check, ChevronDown, ChevronRight, Code2, Copy, Download, FileText, Flame } from 'lucide-react'
import type { AiTraceProjection, OtelSpanRecord } from '@meshonal/core'
import { useAsync } from '../../api'
import { BeeGlyph } from '../../components/identity'
import { EmptyState, ErrorState, Segmented, Skeleton, toast } from '../../components/ui'
import { fmtDuration, fmtTokens } from '../../lib/format'
import { Markdown } from '../../lib/markdown'
import { setQuery } from '../../lib/router'
import { askSteward } from '../../lib/ui-store'

async function copyPayload(text: string, label: string, onDone: () => void) {
  try {
    await navigator.clipboard.writeText(text)
    onDone()
    toast(label, { tone: 'success', duration: 2000 })
  } catch {
    toast('浏览器不允许复制', { tone: 'failed' })
  }
}

/**
 * AI 轨迹视图（GET /api/runs/:runId/trace?format=ai）：
 * 直接展示总管 / Lead / 外部排障模型读到的同一份有界结构化轨迹投影。
 */
export function AiTracePanel({
  runId,
  focusNodeId,
  onClearFocus,
  onLocateSeq,
}: {
  runId: string
  focusNodeId?: string
  onClearFocus?: () => void
  onLocateSeq: (nodeId: string, seq: number) => void
}) {
  const [scope, setScope] = useState<'run' | 'node'>(focusNodeId ? 'node' : 'run')
  const [view, setView] = useState<'markdown' | 'json'>('markdown')
  const [copied, setCopied] = useState(false)
  const targetNode = scope === 'node' ? focusNodeId : undefined
  const q = useAsync((ds) => ds.runTraceAI(runId, targetNode), [runId, targetNode ?? ''])
  const data: AiTraceProjection | undefined = q.data

  if (q.error && !data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!data) {
    return (
      <div className="tr-loading">
        <Skeleton h={44} />
        <Skeleton h={220} />
      </div>
    )
  }

  const rawJson = JSON.stringify({ ...data, markdown: undefined }, null, 2)
  const copySource = view === 'markdown' ? data.markdown : rawJson

  return (
    <div className="tr-proj-wrap">
      <div className="tr-proj-bar">
        <div className="tr-proj-meta">
          <Brain size={15} aria-hidden />
          <b>AI 轨迹投影</b>
          <span className="tr-pill mono">{data.schema}</span>
          <span className="mono num faint">约 {fmtTokens(data.estimatedTokens)} tokens</span>
          <span className="faint">· 与总管 `run_trace` / Lead / 评测共用底层投影</span>
        </div>
        <div className="tr-proj-actions">
          {focusNodeId && (
            <Segmented<'run' | 'node'>
              size="sm"
              ariaLabel="AI 轨迹范围"
              value={scope}
              onChange={(v) => {
                setScope(v)
                if (v === 'run') onClearFocus?.()
              }}
              options={[
                { value: 'run', label: '整条运行' },
                { value: 'node', label: `聚焦 ${focusNodeId.split('/').at(-1)}` },
              ]}
            />
          )}
          <Segmented<'markdown' | 'json'>
            size="sm"
            ariaLabel="AI 视图格式"
            value={view}
            onChange={setView}
            options={[
              { value: 'markdown', label: '摘要 Markdown', icon: FileText },
              { value: 'json', label: '结构化 JSON', icon: Code2 },
            ]}
          />
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => void copyPayload(copySource, view === 'markdown' ? '已复制 AI 诊断摘要' : '已复制 AI 轨迹 JSON', () => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1600)
            })}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            复制给 AI
          </button>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            onClick={() => askSteward(
              targetNode
                ? `请基于运行 ${runId} 中节点 ${targetNode} 的 AI 轨迹投影，分析失败/卡点根因并给出具体修复建议。`
                : `请基于运行 ${runId} 的 AI 轨迹投影，梳理关键因果链、主要瓶颈和下一步建议。`,
              [
                { type: 'run', id: runId, label: runId },
                ...(targetNode ? [{ type: 'node' as const, id: targetNode, parent: runId, label: targetNode }] : []),
              ],
            )}
          >
            <BeeGlyph />
            交给总管分析
          </button>
        </div>
      </div>

      {data.causalChain.length > 0 && (
        <section className="tr-causal-strip" aria-label="关键因果证据链">
          <div className="tr-causal-title">
            <Flame size={13} aria-hidden />
            <b>关键因果证据 ({data.causalChain.length} / {data.evidence.total})</b>
            <span className="faint">点击序号直接跳回原始事件</span>
          </div>
          <div className="tr-causal-list">
            {data.causalChain.map((step, i) => (
              <button
                key={`${step.seq}-${i}`}
                type="button"
                className={`tr-causal-chip${step.kind === 'failure' ? ' is-fail' : ''}`}
                onClick={() => onLocateSeq(step.nodeId, step.seq)}
                title={step.detail ?? step.summary}
              >
                <span className="mono">#{step.seq}</span>
                <span className="mono faint">{step.nodeId.split('/').at(-1)}</span>
                <span className="truncate">{step.summary}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="tr-proj-body">
        {view === 'markdown' ? (
          <div className="tr-ai-md">
            <Markdown source={data.markdown} breaks />
          </div>
        ) : (
          <pre className="tr-json-pre mono">{rawJson}</pre>
        )}
      </div>
    </div>
  )
}

function otelDurationMs(span: OtelSpanRecord): number {
  const s = Number(BigInt(span.startTimeUnixNano) / 1_000_000n)
  const e = Number(BigInt(span.endTimeUnixNano) / 1_000_000n)
  return Number.isFinite(e - s) ? Math.max(0, e - s) : 0
}

/**
 * OTel Span 视图（GET /api/runs/:runId/trace?format=otel）：
 * 与 Langfuse / Arize Phoenix / 外部评测互通的标准 OpenTelemetry Span 投影。
 */
export function OtelTracePanel({ runId }: { runId: string }) {
  const q = useAsync((ds) => ds.runTraceOtel(runId), [runId])
  const [openId, setOpenId] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const data = q.data

  if (q.error && !data) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!data) {
    return (
      <div className="tr-loading">
        <Skeleton h={44} />
        <Skeleton h={220} />
      </div>
    )
  }

  const okCount = data.spans.filter((s) => s.status.code === 'OK').length
  const errCount = data.spans.filter((s) => s.status.code === 'ERROR').length
  const unsetCount = data.spans.length - okCount - errCount
  const jsonText = JSON.stringify(data, null, 2)

  const download = () => {
    const blob = new Blob([jsonText], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${runId}.otel.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="tr-proj-wrap">
      <div className="tr-proj-bar">
        <div className="tr-proj-meta">
          <Code2 size={15} aria-hidden />
          <b>OpenTelemetry Spans</b>
          <span className="mono faint">traceId: {data.traceId}</span>
          <span className="tr-pill ok">OK {okCount}</span>
          {errCount > 0 && <span className="tr-pill fail">ERROR {errCount}</span>}
          {unsetCount > 0 && <span className="tr-pill warn">UNSET {unsetCount}</span>}
        </div>
        <div className="tr-proj-actions">
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => void copyPayload(jsonText, '已复制 OTel JSON', () => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1600)
            })}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            复制 JSON
          </button>
          <button type="button" className="btn btn-xs btn-primary" onClick={download}>
            <Download size={13} />
            导出 .otel.json
          </button>
        </div>
      </div>

      <div className="tr-proj-body">
        {data.spans.length === 0 ? (
          <EmptyState icon={Code2} title="暂无 OTel Span" body="运行尚未产生可导出的调用 Span。" />
        ) : (
          <div className="tr-otel-list">
            {data.spans.slice(0, 200).map((s) => {
              const open = openId === s.spanId
              const dur = otelDurationMs(s)
              const nodeId = typeof s.attributes['meshonal.node_id'] === 'string' ? s.attributes['meshonal.node_id'] : undefined
              return (
                <div key={s.spanId} className={`tr-otel-row${s.status.code === 'ERROR' ? ' is-fail' : ''}`}>
                  <button type="button" className="tr-otel-head" onClick={() => setOpenId(open ? null : s.spanId)}>
                    <span className="tr-caret">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
                    <span className={`tr-kind-tag is-${s.kind}`}>{s.kind.toUpperCase()}</span>
                    <span className="mono truncate">{s.name}</span>
                    <span className={`tr-pill ${s.status.code === 'OK' ? 'ok' : s.status.code === 'ERROR' ? 'fail' : 'warn'}`}>{s.status.code}</span>
                    <span className="mono num faint tr-otel-dur">{fmtDuration(dur)}</span>
                  </button>
                  {open && (
                    <div className="tr-otel-body">
                      <div className="tr-otel-links">
                        <span className="mono faint">spanId: {s.spanId}</span>
                        {s.parentSpanId && <span className="mono faint">parent: {s.parentSpanId}</span>}
                        {nodeId && (
                          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setQuery({ view: 'sessions', node: nodeId })}>
                            在会话中打开
                          </button>
                        )}
                      </div>
                      <pre className="tr-json-pre mono">{JSON.stringify(s, null, 2)}</pre>
                    </div>
                  )}
                </div>
              )
            })}
            {data.spans.length > 200 && (
              <p className="faint mono">共 {data.spans.length} 条 Span，预览前 200 条；点击「导出 .otel.json」获取完整文件。</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
