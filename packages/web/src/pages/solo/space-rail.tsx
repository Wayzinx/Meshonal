import { FolderOpen, MessagesSquare, MessageSquarePlus, X } from 'lucide-react'
import type { StewardThread } from '@meshonal/core'
import { useAsync, type AsyncState } from '../../api'
import { Link, setQuery, useLocation } from '../../lib/router'
import { StewardSidebar } from '../steward/sidebar'
import { useStewardRailActions } from './use-steward-rail'

/**
 * 空间「总控」页内的会话子栏：新对话、团队讨论与派工、总管会话 / 动态、需求与 Agent 会话。
 * 保留左侧主导航为空间页列表，切换总控与总览 / 看板 / 需求只需一次点击。
 */
export function SpaceStewardRail({
  threads,
  open,
  narrow,
  onClose,
}: {
  threads: AsyncState<StewardThread[]>
  open: boolean
  narrow: boolean
  onClose: () => void
}) {
  const { query, spaceId } = useLocation()
  const project = useAsync((ds) => ds.project(), [spaceId])
  const threadId = query.get('thread') ?? undefined
  const isTeam = query.get('room') === 'team'
  const side = query.get('side') === 'feed' ? 'feed' : 'threads'
  const closeIfNarrow = narrow ? onClose : undefined
  const { changed, pick, fresh, onFeed } = useStewardRailActions({ homePath: '/steward', threadId, onNavigate: closeIfNarrow })
  if (!open && !narrow) return null
  return (
    <aside className={`solo-side${narrow && open ? ' is-drawer-open' : ''}`} aria-label="空间总管会话与团队讨论" aria-hidden={narrow && !open ? true : undefined}>
      <div className="solo-side-actions">
        <div className="solo-side-top">
          <button type="button" className="sb-new" onClick={fresh} aria-label="新对话">
            <MessageSquarePlus aria-hidden />
            <span>新对话</span>
          </button>
          {narrow && (
            <button type="button" className="btn btn-ghost btn-icon btn-sm solo-side-close" onClick={onClose} aria-label="关闭会话栏">
              <X aria-hidden />
            </button>
          )}
        </div>
        <Link to="/steward?room=team" className={`solo-side-team${isTeam ? ' active' : ''}`} aria-current={isTeam ? 'page' : undefined} title="与团队讨论、启动流水线或给开发机派工" onClick={closeIfNarrow}>
          <MessagesSquare aria-hidden />
          <span>团队讨论与派工</span>
        </Link>
      </div>
      <StewardSidebar
        view={side}
        onView={(v) => setQuery({ side: v === 'feed' ? 'feed' : undefined })}
        threads={threads}
        current={isTeam ? undefined : threadId}
        onPick={pick}
        onFeed={onFeed}
        onChanged={changed}
      />
      {!!project.data?.requirements.length && (
        <div className="solo-side-reqs">
          <div className="sb-section-title">需求与 Agent 会话</div>
          {project.data.requirements.map((req) => (
            <Link key={req.id} className="sb-req" to={`/req/${encodeURIComponent(req.id)}?tab=chat`} title={`${req.id} · ${req.title}`} onClick={closeIfNarrow}>
              <FolderOpen aria-hidden size={14} />
              <span className="truncate">{req.title}</span>
            </Link>
          ))}
        </div>
      )}
    </aside>
  )
}
