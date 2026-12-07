import { useEffect, useRef } from 'react'
import { FolderOpen, MessagesSquare, MessageSquarePlus } from 'lucide-react'
import type { StewardFeedItem } from '@meshonal/core'
import { invalidate, useAsync } from '../../api'
import { focusAnchor } from '../../components/steward/jump'
import { personalSteward, spacePath } from '../../lib/space'
import { SpaceMark, SpaceSwitcher } from '../../components/space-switcher'
import { Link, navigate, setQuery, useLocation } from '../../lib/router'
import { StewardSidebar } from '../steward/sidebar'
import { RailDevices } from './my-devices'
import '../steward/steward-page.css'

/**
 * 管家等我处理（docs/design/46 §1）：各空间等人处理的条数，与空间侧栏"待办"角标同口径；点一行进那个空间的待办页。
 * 没有待办时整节不显示。
 */
function Pending() {
  const spaces = useAsync((ds) => ds.spaces(), [])
  const waiting = (spaces.data ?? []).filter((s) => (s.pendingAttention ?? 0) > 0)
  if (!waiting.length) return null
  return (
    <div className="sb-section sb-pending">
      <div className="sb-section-title">等我处理</div>
      {waiting.map((s) => (
        <Link key={s.id} to={spacePath(s.id, '/attention')} className="sb-req" title={`${s.name}：${s.pendingAttention} 件事等人处理`}>
          <SpaceMark space={s} size={16} />
          <span className="truncate">{s.name}</span>
          <span className="sb-badge num">{s.pendingAttention}</span>
        </Link>
      ))}
    </div>
  )
}

/**
 * 管家和总管模式的左栏（docs/design/29、46）：新对话 + 会话 / 动态；管家多等我处理和我的设备，总管多空间选择、空间讨论和需求的 Agent 会话。
 * 选中状态全在地址里（?thread= / ?side=feed），对话页按地址变化重置焦点与草稿，这里不需要和页面共享状态。
 */
export default function SoloRail({ collapsed }: { collapsed: boolean }) {
  const { query, spaceId } = useLocation()
  const shared = !personalSteward(location.pathname)
  const project = useAsync(ds => shared ? ds.project() : Promise.resolve(undefined), [spaceId, shared])
  const threadId = query.get('thread') ?? undefined
  const side = query.get('side') === 'feed' ? 'feed' : 'threads'
  // 会话号变了（新建、切换）就重拉一次列表，新会话立刻出现在最上面
  const threads = useAsync((ds) => ds.stewardThreads(), [threadId])
  // 有会话在回复时隔几秒刷新一次，状态徽标（回复中 → 完成 / 出错）跟得上
  const replying = shared || threads.data?.some((t) => t.status === 'replying')
  const reload = useRef(threads.reload)
  reload.current = threads.reload
  useEffect(() => {
    if (!replying) return
    const t = setInterval(() => { if (!document.hidden) reload.current() }, 6000)
    return () => clearInterval(t)
  }, [replying])
  const changed = (deletedId?: string) => {
    if (deletedId && deletedId === threadId) navigate('/solo')
    // 重命名 / 置顶 / 归档之后，Solo 页头读的会话也要跟着刷新，不只是这一栏
    invalidate()
  }
  const pick = (id: string | undefined) => setQuery({ thread: id, room: undefined, focus: undefined }, { replace: false })
  const fresh = () => navigate('/solo')
  const onFeed = (it: StewardFeedItem) => {
    if (it.type === 'proposal') return pick(it.proposal.threadId)
    if (it.type === 'delegation') return pick(it.threadId)
    pick(undefined)
    focusAnchor([it.type === 'risk' ? it.risk.key : 'digest'], 60)
  }
  return (
    <div className="sb-solo">
      {shared && !collapsed && (
        <div className="sb-space">
          <SpaceSwitcher fallbackName={project.data?.name} />
        </div>
      )}
      <button type="button" className="sb-new" onClick={fresh} title={collapsed ? '新对话' : undefined} aria-label="新对话">
        <MessageSquarePlus aria-hidden />
        <span className="sb-label">新对话</span>
      </button>
      {!shared && !collapsed && <Pending />}
      {shared && <Link to="/steward?room=team" className={`sb-item${query.get('room') === 'team' ? ' active' : ''}`} title="空间讨论与开发任务">
        <MessagesSquare aria-hidden /><span className="sb-label">空间讨论与开发</span>
      </Link>}
      {!collapsed && <StewardSidebar view={side} onView={(v) => setQuery({ side: v === 'feed' ? 'feed' : undefined })} threads={threads} current={threadId} onPick={pick} onFeed={onFeed} onChanged={changed} />}
      {!shared && !collapsed && <RailDevices />}
      {shared && !collapsed && !!project.data?.requirements.length && <div className="sb-section">
        <div className="sb-section-title">需求与 Agent 会话</div>
        {project.data.requirements.map(req => <Link key={req.id} className="sb-req" to={`/req/${encodeURIComponent(req.id)}?tab=chat`} title={`${req.id} · ${req.title}`}>
          <FolderOpen aria-hidden size={14} /><span className="truncate">{req.title}</span>
        </Link>)}
      </div>}
    </div>
  )
}
