import { useState } from 'react'
import { Copy, Cpu, FlaskConical, GitBranch, Wrench } from 'lucide-react'
import type { AgentTrace } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { SelectMenu, Drawer, ErrorState, Skeleton, toast } from '../ui'
import { fmtDuration, fmtTokens } from '../../lib/format'
import { navigate } from '../../lib/router'
import { spacePath } from '../../lib/space'
import { useStewardName } from '../../lib/steward-name'

export function StewardTraceDrawer({
  messageId,
  onClose,
  onExported, onReplay, note,
}: {
  messageId?: string
  note?: string
  onClose: () => void
  onExported?: (suiteId: string) => void
  onReplay?: () => void
}) {
  const ds = useSource()
  const name = useStewardName()
  const q = useAsync<AgentTrace | undefined>(
    (s) => (messageId ? s.stewardMessageTrace(messageId) : Promise.resolve(undefined)),
    [messageId],
  )
  const [spaceId, setSpaceId] = useState('')
  // ux-audit: ok 目标空间下拉选项，无数据时只留默认占位项
  const spaces = useAsync(s => messageId ? s.spaces() : Promise.resolve([]), [messageId])
  const destination = spaces.data?.find(space => space.id === spaceId)?.id
  const [exporting, setExporting] = useState(false)

  async function copyOtel() {
    if (!messageId) return
    try {
      const otel = await ds.stewardMessageOtelTrace(messageId)
      await navigator.clipboard.writeText(JSON.stringify(otel, null, 2))
      toast('已复制 OTel GenAI Trace JSON', { tone: 'success' })
    } catch (e) {
      toast('导出 OTel 失败', { body: (e as Error).message, tone: 'failed' })
    }
  }

  async function exportCase() {
    if (!messageId || !destination) return
    setExporting(true)
    try {
      const res = await ds.exportStewardTraceCase(messageId, { spaceId: destination, note })
      const query = new URLSearchParams({ tab: 'suites', suite: res.suiteId, case: res.evalCase.id })
      toast('已保存回归用例，请补充预期结果', {
        body: '运行轨迹只能说明执行过程。补好答案检查项后，再用来判断回复质量。',
        action: { label: '补充预期', onClick: () => { onClose(); navigate(spacePath(destination, `/eval?${query}`)) } },
        tone: 'success',
      })
      onExported?.(res.suiteId)
    } catch (e) {
      toast('沉淀用例失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setExporting(false)
    }
  }

  const trace = q.data
  const totalTok = trace ? (trace.usage.inputTokens ?? 0) + (trace.usage.outputTokens ?? 0) : 0

  return (
    <Drawer
      open={!!messageId}
      onClose={onClose}
      width={600}
      title={`${name}回复轨迹（AgentTrace）`}
      description={trace ? `trace=${trace.traceId} · recipe=${trace.recipeKey ?? '—'}` : undefined}
      headerActions={
        messageId ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {onReplay && <button type="button" className="btn btn-xs" onClick={onReplay}><GitBranch />回放实验</button>}
            <button type="button" className="btn btn-xs" onClick={() => void copyOtel()}>
              <Copy /> OTel JSON
            </button>
            <SelectMenu ariaLabel="保存回归用例的空间" value={destination ?? ''} onChange={setSpaceId}
              options={[{ value: '', label: '选择目标空间' }, ...(spaces.data?.map(s => ({ value: s.id, label: s.name })) ?? [])]} />
            <button type="button" className="btn btn-xs btn-primary" disabled={exporting || !destination} onClick={() => void exportCase()}>
              <FlaskConical /> {exporting ? '沉淀中…' : '沉淀为回归用例'}
            </button>
          </div>
        ) : undefined
      }
    >
      {q.error && !trace && <ErrorState error={q.error} onRetry={q.reload} />}
      {!trace && !q.error && <div style={{ display: 'grid', gap: 12 }}><Skeleton h={64} /><Skeleton h={140} /></div>}
      {trace && (
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
            <div className="card" style={{ padding: '10px 12px' }}>
              <div className="faint" style={{ fontSize: 11 }}>耗时</div>
              <b className="mono num">{fmtDuration(trace.durationMs)}</b>
            </div>
            <div className="card" style={{ padding: '10px 12px' }}>
              <div className="faint" style={{ fontSize: 11 }}>真实 Token{trace.usageEstimated ? '（估）' : ''}</div>
              <b className="mono num">{fmtTokens(totalTok)}</b>
              <div className="mono faint" style={{ fontSize: 11 }}>in {fmtTokens(trace.usage.inputTokens)} / out {fmtTokens(trace.usage.outputTokens)}</div>
            </div>
            <div className="card" style={{ padding: '10px 12px' }}>
              <div className="faint" style={{ fontSize: 11 }}>Span / 评分</div>
              <b className="mono num">{trace.spans.length} spans</b>
              <div className="faint" style={{ fontSize: 11 }}>{trace.scores?.length ? trace.scores.map((s) => `${s.name}:${s.pass ? '赞' : '踩'}`).join(' · ') : '暂无人工评分'}</div>
            </div>
          </div>

          <div>
            <h5 style={{ margin: '0 0 8px', fontSize: 12 }}>执行步骤（LLM / 工具调用）</h5>
            {trace.spans.length === 0 ? (
              <p className="faint" style={{ fontSize: 12 }}>本次回复未触发外部工具调用。</p>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {trace.spans.map((sp) => (
                  <div key={sp.id} className="card" style={{ padding: '10px 12px', display: 'grid', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                      {sp.kind === 'tool' ? <Wrench size={14} /> : <Cpu size={14} />}
                      <span className="mono faint">{sp.kind}</span>
                      <b>{sp.name}</b>
                      <span style={{ flex: 1 }} />
                      <span className="mono faint num">{sp.durationMs ? fmtDuration(sp.durationMs) : '—'}</span>
                    </div>
                    {sp.error && <div className="stw-tool-err">{sp.error}</div>}
                    {sp.input !== undefined && <pre className="stw-pre">{typeof sp.input === 'string' ? sp.input : JSON.stringify(sp.input, null, 2)}</pre>}
                    {sp.output !== undefined && <pre className="stw-pre">{typeof sp.output === 'string' ? sp.output : JSON.stringify(sp.output, null, 2)}</pre>}
                  </div>
                ))}
              </div>
            )}
          </div>

          {trace.input !== undefined && (
            <div>
              <h5 style={{ margin: '0 0 6px', fontSize: 12 }}>用户输入</h5>
              <pre className="stw-pre">{typeof trace.input === 'string' ? trace.input : JSON.stringify(trace.input, null, 2)}</pre>
            </div>
          )}
        </div>
      )}
    </Drawer>
  )
}
