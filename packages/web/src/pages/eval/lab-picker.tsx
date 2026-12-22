import { useState } from 'react'
import type { LabOrigin } from '@meshonal/core'
import { ArrowRight, Search } from 'lucide-react'
import { useAsync } from '../../api'
import { EmptyState, ErrorState, Segmented, SelectMenu, SkeletonRows } from '../../components/ui'
import { fmtDateTime } from '../../lib/format'

type Pick = (origin: LabOrigin) => void
type Scope = 'space' | 'personal'

function Replies({ scope, threadId, pick }: { scope: Scope; threadId: string; pick: Pick }) {
  const q = useAsync(ds => ds.labThreads(scope, threadId), [scope, threadId])
  if (q.error) return <ErrorState compact error={q.error} onRetry={q.reload} />
  if (!q.data) return <SkeletonRows rows={3} />
  if (!q.data.length) return <EmptyState compact title="这段会话还没有完成的回复" body="可在回复结束后重新读取。" action={<button className="btn" onClick={q.reload}>刷新</button>} />
  return <div className="lab-choices">
    {q.data.map(m => <button key={m.id} className="lab-choice pressable" onClick={() => pick({ kind: 'message', scope, threadId, messageId: m.id })}>
      <span>{m.title}</span><time className="mono faint">{fmtDateTime(m.at)}</time><ArrowRight size={14} />
    </button>)}
  </div>
}

function Messages({ pick, scope }: { pick: Pick; scope: Scope }) {
  const q = useAsync(ds => ds.labThreads(scope), [scope])
  const [id, setId] = useState('')
  const [search, setSearch] = useState('')
  if (q.error) return <ErrorState compact error={q.error} onRetry={q.reload} />
  if (!q.data) return <SkeletonRows rows={3} />
  if (!q.data.length) return <EmptyState compact title="还没有会话" body="可以从其他来源选择一条记录。" />
  const threads = q.data.filter(t => t.title.toLowerCase().includes(search.trim().toLowerCase()))
  const thread = threads.find(t => t.id === id) ?? threads[0]
  return <>
    <div className="lab-grid">
      <label className="lab-search"><Search size={14} /><input aria-label="搜索会话" placeholder="搜索会话标题" value={search} onChange={e => setSearch(e.target.value)} /></label>
      <SelectMenu fullWidth ariaLabel="选择会话" placeholder="没有匹配的会话" value={thread?.id} onChange={setId}
        options={threads.map(t => ({ value: t.id, label: t.title, description: fmtDateTime(t.at) }))} />
    </div>
    {thread && <Replies scope={scope} threadId={thread.id} pick={pick} />}
  </>
}

export function LabPicker({ pick, kind, initialScope }: { pick: Pick; kind: 'message' | 'prompt'; initialScope?: Scope }) {
  const [scope, setScope] = useState<Scope>(initialScope ?? 'space')
  const [prompt, setPrompt] = useState('')
  return <div className="lab-surface lab-stack">
    {kind === 'message' && <>
      <div className="lab-row"><Segmented size="sm" ariaLabel="会话范围" value={scope} onChange={setScope} options={[{ value: 'space', label: '空间总管' }, { value: 'personal', label: '个人管家' }]} />
        {scope === 'personal' && <span className="faint">仅列出当前账号的会话。运行实验时会使用目标空间的模型。</span>}</div>
      <Messages key={scope} pick={pick} scope={scope} />
    </>}
    {kind === 'prompt' && <>
      <textarea className="textarea" rows={5} aria-label="自定义提问" placeholder="输入要比较的任务或问题" value={prompt} maxLength={64000} onChange={e => setPrompt(e.target.value)} />
      <div><button className="btn btn-primary" disabled={!prompt.trim()} onClick={() => pick({ kind: 'prompt', prompt })}>使用这段输入<ArrowRight /></button></div>
    </>}
  </div>
}
