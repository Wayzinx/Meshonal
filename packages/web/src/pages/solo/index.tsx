import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CircleHelp, PanelLeftClose, PanelLeftOpen, Settings2 } from 'lucide-react'
import type { StewardContextRef, StewardThread } from '@meshonal/core'
import { useAsync, type AsyncState } from '../../api'
import { useCrumbs } from '../../components/layout'
import { decodeFocus, encodeFocus, EntityFocusContext, sameFocus, type EntityFocusApi, type FocusTarget } from '../../components/steward/focus'
import { focusAnchor } from '../../components/steward/jump'
import { ThreadView } from '../../components/steward/thread-view'
import { DIR_MODE_LABEL, devicePath, dirMode, pickAgent, talkBlocker } from '../../components/steward/talk'
import { AgentIcon } from '../../components/steward/talk-picker'
import { useMyDevices } from '../../components/steward/use-my-devices'
import { Skeleton, SkeletonGrid } from '../../components/ui'
import { fmtRelative } from '../../lib/format'
import { personalSteward } from '../../lib/space'
import { setQuery, useLocation } from '../../lib/router'
import { useStewardName } from '../../lib/steward-name'
import { closeSteward, useStewardDock } from '../../lib/ui-store'
import { HealthDrawer } from '../steward/health-drawer'
import { SettingsDrawer } from '../steward/settings-drawer'
import { FocusPanel } from './focus-panel'
import { SpaceHome, SpaceHomeHead } from '../home/space-home'
import { SoloHero, SoloHome } from './home'
import { QuickStart } from './quick-start'
import { MyDevicesDrawer, openMyDevices } from './my-devices'
import { SpaceStewardRail } from './space-rail'
import { useStewardThreads } from './use-steward-rail'
import '../../components/steward/steward.css'
import '../steward/steward-page.css'
import './entity/entity.css'
import './solo.css'

const TeamPage = lazy(() => import('../team').then((m) => ({ default: m.TeamPage })))

const RAIL_KEY = 'meshonal.steward.rail.collapsed'
/** 会话栏默认收起：首页先看事，不先看历史会话；展开过的人保持展开。 */
function readRailCollapsed(): boolean {
  try {
    return localStorage.getItem(RAIL_KEY) !== '0'
  } catch {
    return true
  }
}

function useNarrowStewardRail(): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.matchMedia('(max-width: 1080px)').matches : false))
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1080px)')
    const on = () => setNarrow(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return narrow
}

function TeamFallback() {
  return (
    <div className="page" aria-busy="true">
      <Skeleton w={160} h={22} style={{ marginBottom: 10 }} />
      <Skeleton w={320} h={12} style={{ marginBottom: 28 }} />
      <SkeletonGrid count={2} />
    </div>
  )
}

/**
 * 个人（管家）与空间首页（总管）共用的整页入口：
 * - 个人页：左侧主栏即个人会话与设备，工作区直接铺满对话与焦点面板；
 * - 空间首页：没选会话时是输入框 + 待办 + 需求进度（pages/home），选了会话就是和总管的对话；左侧有可展开的会话栏。
 */
export function SoloPage() {
  const shared = !personalSteward(location.pathname)
  return shared ? <SpaceControlWorkspace /> : <PersonalSoloPage />
}

function PersonalSoloPage() {
  const { query } = useLocation()
  const threadId = query.get('thread') ?? undefined
  const threads = useAsync((ds) => ds.stewardThreads(), [threadId])
  return <SoloChat shared={false} threads={threads} />
}

function SpaceControlWorkspace() {
  const { query } = useLocation()
  const threadId = query.get('thread') ?? undefined
  const isTeam = query.get('room') === 'team'
  const threads = useStewardThreads(threadId, true)
  const narrow = useNarrowStewardRail()
  const [desktopCollapsed, setDesktopCollapsed] = useState(readRailCollapsed)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const railOpen = narrow ? drawerOpen : !desktopCollapsed

  useEffect(() => {
    if (!narrow) setDrawerOpen(false)
  }, [narrow])
  useEffect(() => {
    if (!drawerOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerOpen])

  const toggleRail = () => {
    if (narrow) return setDrawerOpen((v) => !v)
    setDesktopCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem(RAIL_KEY, next ? '1' : '0')
      } catch {
        /* 隐私模式 */
      }
      return next
    })
  }

  const railToggle = (
    <button
      type="button"
      className={`btn btn-ghost btn-sm solo-rail-toggle${railOpen ? ' btn-icon' : ''}`}
      onClick={toggleRail}
      title={railOpen ? '收起会话栏' : '展开会话栏'}
      aria-label={railOpen ? '收起会话栏' : '展开会话栏'}
      aria-expanded={railOpen}
    >
      {railOpen ? <PanelLeftClose aria-hidden /> : <PanelLeftOpen aria-hidden />}
      {!railOpen && <span>会话</span>}
    </button>
  )

  return (
    <div className="solo-workspace" data-rail={railOpen ? 'open' : 'collapsed'}>
      <SpaceStewardRail threads={threads} open={railOpen} narrow={narrow} onClose={() => setDrawerOpen(false)} />
      {narrow && drawerOpen && <div className="solo-side-scrim" onClick={() => setDrawerOpen(false)} aria-hidden />}
      {isTeam ? (
        <div className="solo-team-pane">
          <Suspense fallback={<TeamFallback />}>
            <TeamPage railToggle={railToggle} />
          </Suspense>
        </div>
      ) : (
        <SoloChat shared threads={threads} railToggle={railToggle} />
      )}
    </div>
  )
}

/**
 * 对话页（docs/design/28）：和管家 / 总管直接对话，需求、运行、节点在会话里实时画出来，右侧焦点面板展开完整视图。
 * ?thread=<id> 选中会话；?focus=requirement:<space>/<id> | run:<space>/<runId>[/<nodeId>] | space:<id> 焦点面板（刷新、分享后回到同一视图）；
 * ?focus=digest | <风险 key> 定位到首页"今天"里那张卡；?side=feed 栏内看动态；?drawer=health | settings | devices 打开抽屉；
 * 个人页 ?device=<id>&agent=<harness> 新对话预先选好设备上的 Agent（docs/design/46 §4）。
 */
function SoloChat({ shared, threads, railToggle }: { shared: boolean; threads: AsyncState<StewardThread[]>; railToggle?: ReactNode }) {
  const { query, spaceId } = useLocation()
  const threadId = query.get('thread') ?? undefined
  const drawer = query.get('drawer') ?? (query.get('settings') ? 'settings' : undefined)
  const rawFocus = query.get('focus')
  const focus = decodeFocus(rawFocus)
  const [draft, setDraft] = useState('')
  const name = useStewardName()
  const requestedHarness = shared && !threadId ? query.get('harness') : null
  // 总管只看得到所在的这一个空间：每条消息都带上它，但不放成可删的标签——删了也不会扩大范围（docs/design/46 §8）
  const scope = useMemo<StewardContextRef[] | undefined>(() => (shared && spaceId ? [{ type: 'space', id: spaceId, label: spaceId }] : undefined), [shared, spaceId])
  const [ctx, setCtx] = useState<StewardContextRef[]>([])
  // 管家页的「跟谁对话」和会话头都要我的设备；设备上下线、在跑数要跟得上（docs/design/46 §4）
  const devices = useMyDevices(!shared, 20_000)
  // ?device=&agent=：从侧栏、设备抽屉点了某台设备上的 Agent，新对话预先选好它
  const talkDevice = query.get('device') ?? undefined
  const talkAgent = query.get('agent') ?? undefined
  const talkInit = useMemo(() => {
    const device = !shared && talkAgent ? devices.data?.find((d) => d.id === talkDevice) : undefined
    if (shared || !talkAgent || !talkDevice) return
    // 目标还在加载或已移除时保留明确选择，不能把给设备的消息发到管家。
    return device ? pickAgent(device, talkAgent) : { device: talkDevice, harness: talkAgent }
  }, [shared, talkDevice, talkAgent, devices.data])
  // ⌘K「问管家：…」要直接发出
  const [ask, setAsk] = useState<{ text: string; context?: StewardContextRef[]; key: number }>()
  // 页头「更新于 N 分钟前」每分钟重算
  const [, setMinute] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setMinute((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])
  // 地址里带了焦点（分享 / 刷新）就先固定，不被会话里的旧对象带走
  const [follow, setFollow] = useState(!focus)
  const followRef = useRef(follow)
  followRef.current = follow
  const title = threads.data?.find((t) => t.id === threadId)?.title ?? '会话'
  useCrumbs(shared ? (threadId ? [{ label: '首页', to: '/' }, { label: title }] : [{ label: '首页' }]) : [{ label: '个人' }], [shared, threadId, title])

  useEffect(() => {
    if (rawFocus && !focus && !threadId) focusAnchor([rawFocus], 120)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawFocus, threadId])

  const show = (t: FocusTarget | undefined) => setQuery({ focus: t ? encodeFocus(t) : undefined })
  const focusKey = focus ? encodeFocus(focus) : ''
  const api = useMemo<EntityFocusApi>(
    () => ({
      offer: (t) => {
        if (followRef.current && !sameFocus(t, decodeFocus(new URLSearchParams(location.search).get('focus')))) show(t)
      },
      open: (t) => {
        setFollow(false)
        show(t)
      },
      current: focus,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [focusKey],
  )

  // 换会话（侧栏点了别的会话或"新对话"）：恢复跟随，由新会话里的对象重新决定焦点；回到首页时清空草稿和上下文
  const drafts = useRef(new Map<string, { draft: string; ctx: StewardContextRef[] }>())
  const lastThread = useRef(threadId)
  const pendingAsk = useRef<{ draft: string; context?: StewardContextRef[]; send?: boolean; key: number } | undefined>(undefined)
  useEffect(() => {
    if (lastThread.current === threadId) return
    if (lastThread.current) {
      if (draft || ctx.length) drafts.current.set(lastThread.current, { draft, ctx })
      else drafts.current.delete(lastThread.current)
    }
    lastThread.current = threadId
    setFollow(true)
    if (threadId) {
      const stored = drafts.current.get(threadId)
      setDraft(stored?.draft ?? '')
      setCtx(stored?.ctx ?? [])
    } else {
      const pending = pendingAsk.current
      setDraft(pending && !pending.send ? pending.draft : '')
      setCtx(pending?.context ?? [])
      if (pending?.send) setAsk({ text: pending.draft, context: pending.context, key: pending.key })
      pendingAsk.current = undefined
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId])

  // 这一页本身就是和管家的对话，不再叠停靠面板：进来时面板若还开着就收起；之后的"问管家"（⌘J、带问题的入口）落到本页
  const dock = useStewardDock()
  const seenAsk = useRef(dock.nonce)
  useEffect(() => {
    if (!dock.open) return
    const fresh = dock.nonce !== seenAsk.current
    seenAsk.current = dock.nonce
    closeSteward()
    if (!fresh) return
    if (dock.threadId) setQuery({ thread: dock.threadId })
    else if (dock.prefill && threadId) {
      // 带着新问题：开新对话（和停靠面板一致），草稿等回到首页后再填（要直接发的回到首页后发出）
      pendingAsk.current = { draft: dock.prefill, context: dock.context, send: dock.send, key: dock.nonce }
      setQuery({ thread: undefined, focus: undefined })
    } else if (dock.prefill) {
      if (dock.context) setCtx(dock.context)
      if (dock.send) setAsk({ text: dock.prefill, context: dock.context, key: dock.nonce })
      else setDraft(dock.prefill)
    }
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.solo-main textarea')?.focus())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dock.open, dock.nonce])
  const onCreated = useCallback((t: StewardThread) => setQuery({ thread: t.id, harness: undefined, device: undefined, agent: undefined, focus: undefined }), [])
  const current = threads.data?.find((t) => t.id === threadId)
  const device = !shared && current?.runtime?.device ? current.runtime : undefined
  const blocker = device && talkBlocker(device, devices.data ?? undefined)

  return (
    <EntityFocusContext.Provider value={api}>
      <div className="solo" data-panel={focus ? 'open' : undefined}>
        <section className="solo-main" aria-label={threadId ? '对话' : `${name}首页`}>
          <header className={`solo-head${railToggle ? ' has-rail-toggle' : ''}`} data-mode={threadId ? 'thread' : 'home'}>
            {railToggle}
            {threadId && (
              <>
                <h2 className="solo-head-title truncate">{current?.title ?? '会话'}</h2>
                {device && (
                  <span className="solo-head-device truncate" title={blocker ?? '在回复下方点「带上下文继续」可更换设备、Agent 和目录'} data-warn={blocker ? '' : undefined}>
                    <AgentIcon harness={device.harness ?? ''} size={13} />
                    {devicePath(device, devices.data ?? undefined)}
                    {DIR_MODE_LABEL[dirMode(device)] && ` · ${DIR_MODE_LABEL[dirMode(device)]}`}
                  </span>
                )}
                <span className="solo-head-meta faint" title={shared ? '本空间成员可见' : '对话保存在 Hub，其他空间成员不可见'}>
                  {current && <span className="num">{fmtRelative(current.updatedAt)}</span>}
                  {current && (
                    <span className="solo-head-sep" aria-hidden>
                      ·
                    </span>
                  )}
                  <span className="solo-head-scope">{shared ? '空间可见' : '个人 · Hub 保存'}</span>
                </span>
                <span className="solo-head-gap" />
              </>
            )}
            <span className="solo-head-tools">
              {!threadId && <button type="button" className="btn btn-ghost btn-sm solo-head-btn" onClick={() => setQuery({ drawer: 'guide' })}>
                <CircleHelp aria-hidden />快速上手
              </button>}
              <button type="button" className="btn btn-ghost btn-icon btn-sm solo-head-icon" title={`${name}设置`} aria-label={`${name}设置`} onClick={() => setQuery({ drawer: 'settings' })}>
                <Settings2 aria-hidden />
              </button>
            </span>
          </header>
          <ThreadView
            className={`solo-thread${shared ? ' is-space-home' : ''}`}
            initialRuntime={shared ? (requestedHarness ? { harness: requestedHarness } : undefined) : talkInit}
            talk={shared ? undefined : { devices: devices.data, onManage: () => openMyDevices(), onOpen: devices.reload }}
            threadId={threadId}
            scope={scope}
            onThreadCreated={onCreated}
            draft={draft}
            onDraft={setDraft}
            context={ctx}
            onContext={setCtx}
            autoFocus
            globalMentions
            placeholder={`问${name}，或 @ 一个需求、运行、节点`}
            ask={ask}
            onAskConsumed={() => setAsk(undefined)}
            hero={shared ? <SpaceHomeHead /> : <SoloHero />}
            empty={shared ? <SpaceHome /> : (ask) => (
              <SoloHome
                defaultBriefOpen={Boolean(rawFocus && !focus)}
                ask={(text, c) => {
                  if (c) setCtx(c)
                  ask(text, c)
                }}
              />
            )}
          />
        </section>
        {focus && (
          <FocusPanel
            target={focus}
            follow={follow}
            onFollow={setFollow}
            onTarget={(t) => {
              setFollow(false)
              show(t)
            }}
            onClose={() => {
              setFollow(false)
              show(undefined)
            }}
          />
        )}
      </div>
      {drawer === 'guide' && <QuickStart onClose={() => setQuery({ drawer: undefined })} />}
      <HealthDrawer open={drawer === 'health'} onClose={() => setQuery({ drawer: undefined })} />
      <SettingsDrawer open={drawer === 'settings'} onClose={() => setQuery({ drawer: undefined, settings: undefined })} />
      {!shared && <MyDevicesDrawer open={drawer === 'devices'} adding={query.get('pair') === 'new'} devices={devices} onClose={() => setQuery({ drawer: undefined, pair: undefined })} />}
    </EntityFocusContext.Provider>
  )
}
