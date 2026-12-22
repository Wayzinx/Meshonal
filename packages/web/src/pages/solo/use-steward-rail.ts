import { useEffect, useRef } from 'react'
import type { StewardFeedItem, StewardThread } from '@meshonal/core'
import { invalidate, useAsync, type AsyncState } from '../../api'
import { focusAnchor } from '../../components/steward/jump'
import { navigate, setQuery } from '../../lib/router'

/** 拉取并按需轮询管家 / 总管会话列表：有会话在回复或处于共享总管页时每 6 秒同步一次状态。 */
export function useStewardThreads(threadId: string | undefined, alwaysPoll: boolean): AsyncState<StewardThread[]> {
  const threads = useAsync((ds) => ds.stewardThreads(), [])
  const replying = alwaysPoll || threads.data?.some((t) => t.status === 'replying')
  const reload = useRef(threads.reload)
  reload.current = threads.reload
  // 切换 / 新建会话时静默重拉，保留现有列表避免闪白
  const prevThread = useRef(threadId)
  useEffect(() => {
    if (prevThread.current === threadId) return
    prevThread.current = threadId
    reload.current()
  }, [threadId])
  useEffect(() => {
    if (!replying) return
    const t = setInterval(() => {
      if (!document.hidden) reload.current()
    }, 6000)
    return () => clearInterval(t)
  }, [replying])
  return threads
}

/** 会话 / 动态列表通用的切会话、开新对话、变更刷新和动态定位动作。 */
export function useStewardRailActions(opts: { homePath: string; threadId?: string; onNavigate?: () => void }) {
  const { homePath, threadId, onNavigate } = opts
  const changed = (deletedId?: string) => {
    if (deletedId && deletedId === threadId) navigate(homePath)
    // 重命名 / 置顶 / 归档之后，页头读的会话也要跟着刷新，不只是列表栏
    invalidate()
  }
  const pick = (id: string | undefined) => {
    setQuery({ thread: id, room: undefined, focus: undefined }, { replace: false })
    onNavigate?.()
  }
  const fresh = () => {
    navigate(homePath)
    onNavigate?.()
  }
  const onFeed = (it: StewardFeedItem) => {
    if (it.type === 'proposal') return pick(it.proposal.threadId)
    if (it.type === 'delegation') return pick(it.threadId)
    pick(undefined)
    focusAnchor([it.type === 'risk' ? it.risk.key : 'digest'], 60)
  }
  return { changed, pick, fresh, onFeed }
}
