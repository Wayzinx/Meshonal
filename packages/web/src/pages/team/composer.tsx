import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Lock, MessageCircle, RotateCw, Send, Terminal, Workflow } from 'lucide-react'
import type { WorkflowSummary } from '@meshonal/core'
import type { DataSource } from '../../api/source'
import type { TeamMessage, TeamMode, TeamNode, TeamPost, TeamSnapshot } from '../../api/team'
import { fmtDateTime } from '../../lib/format'
import { Link, useLocation } from '../../lib/router'
import { Segmented, SelectMenu, Skeleton } from '../../components/ui'
import { deviceDraft, discussionPreview, nodeKey, teamPost } from './model'
import { denied } from './use-team'

const MODES = [
  { value: 'chat', label: '聊天', icon: MessageCircle },
  { value: 'workflow', label: '编排开发', icon: Workflow },
  { value: 'vibe', label: '直接开发', icon: Terminal },
] satisfies Array<{ value: TeamMode; label: string; icon: typeof Workflow }>

const PROMPT: Record<TeamMode, string> = {
  chat: '向总管提问，或留下要同步的信息…',
  workflow: '描述需求、交付目标和验收标准…',
  vibe: '描述要在开发机上完成的任务…',
}

const ACTION: Record<TeamMode, { label: string; hint: string }> = {
  chat: { label: '发送消息', hint: '向空间总管提问或同步消息。聊天不会创建需求或派发开发任务。' },
  workflow: { label: '创建需求并启动', hint: '你将成为需求负责人。提交后会启动所选流水线，进度和结果可从本条消息查看。' },
  vibe: { label: '派到开发机', hint: '直接交给所选 Agent 执行，不创建需求。代码改动留在开发机，请在该机核对差异和测试结果。' },
}

const SEND_TIMEOUT_MS = 60_000
const SLOW_MS = 3_000
const requestId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')

interface Props {
  source: DataSource
  nodes: TeamNode[]
  messages: TeamMessage[]
  workflows: WorkflowSummary[]
  workflowsLoading: boolean
  workflowsError?: Error
  reloadWorkflows: () => void
  readOnly?: string
  showMembers: boolean
  isCurrent: () => boolean
  onSnapshot: (snapshot: TeamSnapshot) => void
  onDenied: () => void
}

export function TeamComposer({ source, nodes, messages, workflows, workflowsLoading, workflowsError, reloadWorkflows, readOnly, showMembers, isCurrent, onSnapshot, onDenied }: Props) {
  const { query } = useLocation()
  const [draft, setDraft] = useState(() => deviceDraft(query))
  const [attempt, setAttempt] = useState<TeamPost>()
  const [error, setError] = useState<string>()
  const [sending, setSending] = useState(false)
  const [slow, setSlow] = useState(false)
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])

  const send = async (payload: TeamPost) => {
    if (active.current || readOnly || !isCurrent()) return
    const controller = new AbortController()
    active.current = controller
    setAttempt(payload)
    setSending(true)
    setSlow(false)
    setError(undefined)
    const slowTimer = window.setTimeout(() => setSlow(true), SLOW_MS)
    const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS)
    try {
      const snapshot = await source.postTeamMessage(payload, AbortSignal.any([controller.signal, timeout]))
      if (controller.signal.aborted || !isCurrent()) return
      onSnapshot(snapshot)
      setDraft((current) => ({ ...current, text: '', includeDiscussion: false }))
      setAttempt(undefined)
    } catch (error) {
      if (controller.signal.aborted || !isCurrent()) return
      if (denied(error)) onDenied()
      setError(timeout.aborted ? '等待服务响应超时。请求可能已被收到。' : error instanceof Error ? error.message : String(error))
    } finally {
      clearTimeout(slowTimer)
      active.current = undefined
      if (!controller.signal.aborted && isCurrent()) setSending(false)
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (attempt || readOnly || active.current || !isCurrent()) return
    const payload = teamPost(draft, workflows, nodes, requestId())
    if (payload) void send(payload)
  }
  const online = nodes.some((node) => node.online)
  const selectedWorkflow = workflows.some((workflow) => workflow.id === draft.workflowId) ? draft.workflowId : ''
  const selectedNode = nodes.some((node) => node.online && nodeKey(node) === draft.nodeKey) ? draft.nodeKey : ''
  const locked = !!attempt || !!readOnly
  const preview = draft.mode === 'workflow' ? discussionPreview(messages) : []

  return (
    <form className="team-composer" onSubmit={submit} aria-label="发送空间消息">
      <div className="team-mode-row">
        <Segmented value={draft.mode} onChange={(mode) => setDraft((current) => ({ ...current, mode }))} ariaLabel="消息模式" options={MODES.map((option) => ({ ...option, disabled: !!attempt }))} />
        {readOnly && <span className="team-readonly"><Lock aria-hidden /> 只读</span>}
      </div>
      <p id="team-mode-hint" className="team-mode-hint" aria-live="polite">{ACTION[draft.mode].hint}</p>
      {draft.mode === 'workflow' && (
        <div className="team-target">
          <label htmlFor="team-workflow">流水线</label>
          <SelectMenu id="team-workflow" ariaLabel="流水线" value={selectedWorkflow} disabled={!!attempt || workflows.length === 0}
            onChange={workflowId => setDraft(current => ({ ...current, workflowId }))}
            options={[{ value: '', label: '选择流水线' }, ...workflows.map(w => ({ value: w.id, label: `${w.title} · ${w.id}` }))]} />
          {workflowsError ? <p role="alert">无法加载流水线。<button type="button" className="btn btn-sm" onClick={reloadWorkflows}>重试</button></p>
            : workflowsLoading && workflows.length === 0 ? <div role="status" aria-label="正在读取流水线"><Skeleton w="60%" h={16} /></div>
            : workflows.length === 0 ? <p>当前空间没有流水线。<Link to="/workflows">查看流水线</Link></p> : null}
        </div>
      )}
      {draft.mode === 'workflow' && preview.length > 0 && (
        <div className="team-discussion">
          <label><input type="checkbox" checked={!!draft.includeDiscussion} disabled={locked} onChange={event => setDraft({ ...draft, includeDiscussion: event.target.checked })} /> 将最近 {preview.length} 条空间消息附入需求</label>
          <details>
            <summary>预览讨论记录</summary>
            <p>取提交前最近 8 条消息，每条最多 800 个字符。提交前有新消息时，所附内容也会更新。</p>
            <ol tabIndex={0} aria-label="可附入需求的讨论记录">
              {preview.map(message => (
                <li key={message.id}>
                  <strong>{message.role === 'steward' ? '空间总管' : message.author}</strong>
                  <time dateTime={message.at}>{fmtDateTime(message.at)}</time>
                  {message.truncated && <span>仅含前 800 个字符</span>}
                  <p>{message.text}</p>
                </li>
              ))}
            </ol>
          </details>
        </div>
      )}
      {draft.mode === 'vibe' && (
        <div className="team-target">
          <label htmlFor="team-node">开发机与 Agent</label>
          <SelectMenu id="team-node" ariaLabel="开发机与 Agent" value={selectedNode} disabled={!!attempt || !online}
            onChange={key => setDraft(current => ({ ...current, nodeKey: key }))}
            options={[{ value: '', label: '选择在线开发机' }, ...nodes.map(node => ({ value: nodeKey(node), label: `${node.displayName ?? node.id} · ${node.harness} · ${node.online ? '在线' : '离线'}`, disabled: !node.online }))]} />
          {!online && <p>没有在线开发机。请先<Link to="/devices">连接设备</Link>。</p>}
          {online && draft.nodeKey && !selectedNode && <p role="status">之前选择的设备或 Agent 已不可用，请重新选择。</p>}
          <p>同时发送最近最多 12 条空间消息和 6 项关联任务的状态及结果摘要，供 Agent 参考。</p>
        </div>
      )}
      <textarea className="textarea team-textarea" aria-label="消息内容" aria-describedby="team-mode-hint" rows={3} value={draft.text} placeholder={PROMPT[draft.mode]} disabled={locked} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
      <div className="team-composer-footer">
        {readOnly ? <span>{readOnly} {showMembers && <Link to="/settings?tab=members">空间成员</Link>}</span> : <span>本空间成员可见</span>}
        <button className="btn btn-primary" type="submit" disabled={locked || !teamPost(draft, workflows, nodes, '')}>
          <Send aria-hidden /> {ACTION[draft.mode].label}
        </button>
      </div>
      {sending && <p className="team-send-note" role="status">{slow ? '服务响应较慢，仍在等待。无需再次提交。' : <span aria-label="正在提交消息"><Skeleton w={90} h={12} /></span>}</p>}
      {error && attempt && (
        <div className="team-send-error">
          <p role="alert">{error} {!readOnly && '重试会使用同一请求编号。'}</p>
          <div className="team-actions">
            <button className="btn btn-sm" type="button" disabled={!!readOnly} onClick={() => void send(attempt)}><RotateCw aria-hidden /> 重试</button>
            <button className="btn btn-sm btn-ghost" type="button" onClick={() => { setAttempt(undefined); setError(undefined) }}>返回草稿</button>
          </div>
        </div>
      )}
    </form>
  )
}
