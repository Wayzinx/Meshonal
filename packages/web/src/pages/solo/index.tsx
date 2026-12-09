import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, Settings2 } from 'lucide-react'
import type { StewardContextRef, StewardThread } from '@meshonal/core'
import { useAsync } from '../../api'
import { useCrumbs } from '../../components/layout'
import { decodeFocus, encodeFocus, EntityFocusContext, sameFocus, type EntityFocusApi, type FocusTarget } from '../../components/steward/focus'
import { focusAnchor } from '../../components/steward/jump'
import { ThreadView } from '../../components/steward/thread-view'
import { DIR_MODE_LABEL, devicePath, dirMode, pickAgent, talkBlocker } from '../../components/steward/talk'
import { AgentIcon } from '../../components/steward/talk-picker'
import { useMyDevices } from '../../components/steward/use-my-devices'
import { fmtRelative } from '../../lib/format'
import { personalSteward } from '../../lib/space'
import { setQuery, useLocation } from '../../lib/router'
import { useStewardName } from '../../lib/steward-name'
import { closeSteward, useStewardDock } from '../../lib/ui-store'
import { HealthDrawer } from '../steward/health-drawer'
import { SettingsDrawer } from '../steward/settings-drawer'
import { FocusPanel } from './focus-panel'
import { SoloHero, SoloHome } from './home'
import { MyDevicesDrawer, openMyDevices } from './my-devices'
import '../../components/steward/steward.css'
import '../steward/steward-page.css'
import './entity/entity.css'
import './solo.css'

/**
 * Solo（docs/design/28）：和管家直接对话，需求、运行、节点在会话里实时画出来，右侧焦点面板展开完整视图。取代原来的 /steward 整页。
 * ?thread=<id> 选中会话；?focus=requirement:<space>/<id> | run:<space>/<runId>[/<nodeId>] | space:<id> 焦点面板（刷新、分享后回到同一视图）；
 * ?focus=digest | <风险 key> 定位到首页"今天"里那张卡；?side=feed 左栏看动态；?drawer=health | settings | devices 打开抽屉；
 * 管家页 ?device=<id>&agent=<harness> 新对话预先选好设备上的 Agent（docs/design/46 §4）。
 * 会话列表在 App 侧栏的 Solo 模式里（pages/solo/rail.tsx，docs/design/29），这里只有对话和焦点面板。
 */
export function SoloPage() {
  const { query, spaceId } = useLocation()
  const threadId = query.get('thread') ?? undefined
  const drawer = query.get('drawer') ?? (query.get('settings') ? 'settings' : undefined)
  const rawFocus = query.get('focus')
  const focus = decodeFocus(rawFocus)
  const threads = useAsync((ds) => ds.stewardThreads(), [threadId])
  const [draft, setDraft] = useState('')
  const shared = !personalSteward(location.pathname)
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
    return device && talkAgent ? pickAgent(device, talkAgent) : undefined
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
  useCrumbs([{ label: name }], [name])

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
  const lastThread = useRef(threadId)
  const pendingAsk = useRef<{ draft: string; context?: StewardContextRef[]; send?: boolean; key: number } | undefined>(undefined)
  useEffect(() => {
    if (lastThread.current === threadId) return
    lastThread.current = threadId
    setFollow(true)
    if (!threadId) {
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
  const onCreated = useCallback((t: StewardThread) => setQuery({ thread: t.id, harness: undefined, device: undefined, agent: undefined }), [])
  const current = threads.data?.find((t) => t.id === threadId)
  const device = !shared && current?.runtime?.device ? current.runtime : undefined
  const blocker = device && talkBlocker(device, devices.data ?? undefined)

  return (
    <EntityFocusContext.Provider value={api}>
      <div className="solo" data-panel={focus ? 'open' : undefined}>
        <section className="solo-main" aria-label={threadId ? '对话' : `${name}首页`}>
          <header className="solo-head" data-mode={threadId ? 'thread' : 'home'}>
            {threadId && (
              <>
                <h2 className="solo-head-title truncate">{current?.title ?? '会话'}</h2>
                {device && (
                  <span className="solo-head-device truncate" title={blocker ?? '设备会话绑定了设备、Agent 和目录；要换请开新会话'} data-warn={blocker ? '' : undefined}>
                    <AgentIcon harness={device.harness ?? ''} size={13} />
                    {devicePath(device, devices.data ?? undefined)}
                    {DIR_MODE_LABEL[dirMode(device)] && ` · ${DIR_MODE_LABEL[dirMode(device)]}`}
                  </span>
                )}
                <span className="solo-head-meta faint" title={shared ? '本空间成员可见' : '会话保存在 Hub 上，其他成员看不到'}>
                  {current && <span className="num">{fmtRelative(current.updatedAt)}</span>}
                  {current && (
                    <span className="solo-head-sep" aria-hidden>
                      ·
                    </span>
                  )}
                  <span className="solo-head-scope">{shared ? '空间可见' : '仅自己可见'}</span>
                </span>
                <span className="solo-head-gap" />
              </>
            )}
            <span className="solo-head-tools">
              <button type="button" className="btn btn-ghost btn-sm solo-head-btn" onClick={() => setQuery({ drawer: 'health' })}>
                <Activity aria-hidden />
                产品健康
              </button>
              <button type="button" className="btn btn-ghost btn-icon btn-sm solo-head-icon" title={`${name}设置`} aria-label={`${name}设置`} onClick={() => setQuery({ drawer: 'settings' })}>
                <Settings2 aria-hidden />
              </button>
            </span>
          </header>
          <ThreadView
            className="solo-thread"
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
            hero={<SoloHero />}
            empty={(ask) => (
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
      <HealthDrawer open={drawer === 'health'} onClose={() => setQuery({ drawer: undefined })} />
      <SettingsDrawer open={drawer === 'settings'} onClose={() => setQuery({ drawer: undefined, settings: undefined })} />
      {!shared && <MyDevicesDrawer open={drawer === 'devices'} adding={query.get('pair') === 'new'} devices={devices} onClose={() => setQuery({ drawer: undefined, pair: undefined })} />}
    </EntityFocusContext.Provider>
  )
}
