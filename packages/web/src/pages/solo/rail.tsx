import { MessageSquarePlus } from 'lucide-react'
import { useAsync } from '../../api'
import { spacePath } from '../../lib/space'
import { SpaceMark } from '../../components/space-switcher'
import { Link, setQuery, useLocation } from '../../lib/router'
import { StewardSidebar } from '../steward/sidebar'
import { RailDevices } from './my-devices'
import { useStewardRailActions, useStewardThreads } from './use-steward-rail'
import '../attention-links.css'
import '../steward/steward-page.css'

// 空间列表只提供全员待办数，个人筛选留到目标空间计算，避免逐个空间加载成员与需求。
function Pending() {
  const spaces = useAsync((ds) => ds.spaces(), [])
  const waiting = (spaces.data ?? []).filter((s) => (s.pendingAttention ?? 0) > 0)
  if (!waiting.length) return null
  return (
    <div className="sb-section sb-pending">
      <div className="sb-section-title">全员待办</div>
      {waiting.map((s) => (
        <div key={s.id} className="sb-attention-links">
          <Link to={spacePath(s.id, '/attention?scope=all')} className="sb-req" title={`${s.name} 全员待办 ${s.pendingAttention} 项`}>
            <SpaceMark space={s} size={16} />
            <span className="truncate">{s.name}</span>
            <span className="sb-badge num">{s.pendingAttention}</span>
          </Link>
          <Link to={spacePath(s.id, '/attention?scope=mine')} className="sb-req" aria-label={`查看 ${s.name} 派给我的待办`}>我的</Link>
        </div>
      ))}
    </div>
  )
}

/**
 * 个人模式的左栏（docs/design/29、46）：新对话 + 各空间待办 + 会话 / 动态 + 我的设备。
 * 选中状态全在地址里（?thread= / ?side=feed），对话页按地址变化重置焦点与草稿，这里不需要和页面共享状态。
 */
export default function SoloRail({ collapsed }: { collapsed: boolean }) {
  const { query } = useLocation()
  const threadId = query.get('thread') ?? undefined
  const side = query.get('side') === 'feed' ? 'feed' : 'threads'
  const threads = useStewardThreads(threadId, false)
  const { changed, pick, fresh, onFeed } = useStewardRailActions({ homePath: '/personal', threadId })
  return (
    <div className="sb-solo">
      <button type="button" className="sb-new" onClick={fresh} title={collapsed ? '新对话' : undefined} aria-label="新对话">
        <MessageSquarePlus aria-hidden />
        <span className="sb-label">新对话</span>
      </button>
      {!collapsed && <Pending />}
      {!collapsed && <StewardSidebar view={side} onView={(v) => setQuery({ side: v === 'feed' ? 'feed' : undefined })} threads={threads} current={threadId} onPick={pick} onFeed={onFeed} onChanged={changed} />}
      {!collapsed && <RailDevices />}
    </div>
  )
}
