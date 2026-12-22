import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown } from 'lucide-react'
import { Bee } from '../mascot'
import type { StewardContextRef, StewardMessage, StewardRuntime, StewardThread, UserDevice } from '@meshonal/core'
import { ErrorState, Skeleton, SkeletonText, TypewriterGlint, toast } from '../ui'
import { Composer } from './composer'
import { RuntimePicker } from './runtime-picker'
import { agentName, findTarget, submitDraft } from './talk'
import { AgentIcon, DeviceChip, TalkPicker } from './talk-picker'
import { MessageView } from './message'
import { SubmitToSpaceDialog } from './submit-to-space'
import { ContinueThreadDialog } from './continue-thread'
import { continuationBlocker } from './handoff'
import { replyText } from './handoff-text'
import { HandoffLinks } from './handoff-links'
import { useHandoffs } from './use-handoffs'
import { Link } from '../../lib/router'
import { useStewardThread } from './use-thread'
import { useStewardName } from '../../lib/steward-name'
import './steward.css'

export interface ThreadViewProps {
  initialRuntime?: StewardRuntime
  threadId?: string
  onThreadCreated: (t: StewardThread) => void
  draft: string
  onDraft: (v: string) => void
  context: StewardContextRef[]
  onContext: (next: StewardContextRef[]) => void
  /** 每条消息都带上、但不放进输入框标签的上下文：总管所在的空间（docs/design/46 §8）。 */
  scope?: StewardContextRef[]
  /** 没有会话时显示（欢迎 / 今日汇报）；函数形式拿到 ask(text)：直接发出一条消息。 */
  empty?: ReactNode | ((ask: (text: string, ctx?: StewardContextRef[]) => void) => ReactNode)
  autoFocus?: boolean
  className?: string
  /** 没有会话时输入框居中（Solo 首页）：hero 在输入框上方，empty 在下方。 */
  hero?: ReactNode
  /** @ 引用跨全部空间找（Solo）。 */
  globalMentions?: boolean
  placeholder?: string
  /** 外面要直接发出的一句话（⌘K「问管家：…」）：key 变了就发一次；context 缺省用输入框上方的上下文。 */
  ask?: { text: string; context?: StewardContextRef[]; key: number }
  onAskConsumed?: () => void
  /**
   * 管家页（docs/design/46 §4）：左下角是「跟谁对话」而不是模型选择器。devices 为 null 表示服务端没有账号设备，只能找管家；
   * undefined 表示还在读。
   */
  talk?: { devices: UserDevice[] | null | undefined; onManage: () => void; onOpen?: () => void }
}

function ThreadSkeleton() {
  return (
    <div className="stw-thread-sk" role="status" aria-label="正在读取会话">
      <Skeleton w="46%" h={34} r={10} style={{ marginLeft: 'auto' }} />
      <div style={{ display: 'flex', gap: 12 }}>
        <Skeleton w={28} h={28} r={8} />
        <div style={{ flex: 1, display: 'grid', gap: 10 }}>
          <Skeleton w="72%" h={30} r={6} />
          <SkeletonText lines={3} />
        </div>
      </div>
      <Skeleton w="38%" h={34} r={10} style={{ marginLeft: 'auto' }} />
    </div>
  )
}

/** 会话：消息列表（贴底自动滚动，用户往上翻时不打扰）+ 输入框。整页与停靠面板共用。 */
export function ThreadView({ threadId, initialRuntime, onThreadCreated, draft, onDraft, context, onContext, scope, empty, autoFocus, className, hero, globalMentions, placeholder, ask, onAskConsumed, talk }: ThreadViewProps) {
  const t = useStewardThread(threadId, onThreadCreated)
  const name = useStewardName()
  // 新会话还没有 id：选的 runtime 先记在这里，第一条消息带上（docs/design/30 §2）
  const [draftRuntime, setDraftRuntime] = useState<StewardRuntime | undefined>(initialRuntime)
  useEffect(() => { if (threadId) setDraftRuntime(undefined) }, [threadId])
  // 新对话的预选（管家页 ?device=&agent=）要等设备列表读回来才算得出，比首次渲染晚
  const initialKey = JSON.stringify(initialRuntime ?? null)
  useEffect(() => {
    if (!threadId && initialRuntime) setDraftRuntime(initialRuntime)
    // 只在预选本身变了时带上，不覆盖人在选择器里换过的
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialKey])
  const runtime = threadId ? t.thread?.runtime : draftRuntime
  const changeRuntime = (next: StewardRuntime | null) => {
    if (!threadId) return setDraftRuntime(next ?? undefined)
    t.setRuntime(next).catch((e: Error) => toast('没换成', { tone: 'failed', body: e.message }))
  }
  const list = useRef<HTMLDivElement>(null)
  const msgsRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const [scrolledUp, setScrolledUp] = useState(false)
  const lastSteward = [...t.messages].reverse().find((m) => m.role === 'steward')?.id

  const landed = useRef<string>(undefined)
  useEffect(() => {
    stick.current = true
    setAwayFromBottom(false)
    setScrolledUp(false)
  }, [threadId])
  // 首屏：有待你决定的提案就停在它那里（并高亮），否则到底；之后只有贴底时才跟随
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (threadId && !t.loading && t.messages.length && landed.current !== threadId) {
      landed.current = threadId
      const pending = Object.values(t.proposals).find((p) => p.status === 'pending' && t.messages.some((m) => m.proposalIds?.includes(p.id)))
      const target = pending && el.querySelector<HTMLElement>(`[data-steward-anchor="${CSS.escape(pending.id)}"]`)
      if (target) {
        el.scrollTop = target.offsetTop - 16
        stick.current = false
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight
        setAwayFromBottom(dist > 120)
        setScrolledUp(dist > 12)
        target.classList.add('jump-highlight')
        setTimeout(() => target.classList.remove('jump-highlight'), 2500)
        return
      }
    }
    if (stick.current) {
      el.scrollTop = el.scrollHeight
      setAwayFromBottom(false)
      setScrolledUp(false)
    } else {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight
      setAwayFromBottom(dist > 120)
      setScrolledUp(dist > 12)
    }
  }, [threadId, t.messages, t.proposals, t.loading, t.waiting])

  const scrollToBottom = () => {
    const el = list.current
    if (!el) return
    stick.current = true
    setAwayFromBottom(false)
    setScrolledUp(false)
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
  }

  const blocked = talk && continuationBlocker(runtime, talk.devices)
  const send = (text: string, extra: { context: StewardContextRef[]; attachments: Array<{ name: string; content: string }> }) => {
    if (blocked) {
      toast('消息未发送', { tone: 'waiting', body: blocked })
      talk?.onOpen?.()
      return Promise.resolve(false)
    }
    stick.current = true
    setAwayFromBottom(false)
    const fixed = (scope ?? []).filter((s) => !extra.context.some((c) => c.type === s.type && c.id === s.id))
    const context = [...fixed, ...extra.context]
    return t.send(text, { context: context.length ? context : undefined, attachments: extra.attachments.length ? extra.attachments : undefined, runtime: draftRuntime })
  }
  const activeThread = useRef(threadId)
  useLayoutEffect(() => {
    activeThread.current = threadId
    return () => { activeThread.current = undefined }
  }, [threadId])
  const askedKey = useRef<number>(undefined)
  useEffect(() => {
    if (!ask || askedKey.current === ask.key) return
    askedKey.current = ask.key
    onAskConsumed?.()
    onDraft('')
    const originalThread = threadId
    void send(ask.text, { context: ask.context ?? context, attachments: [] }).then((sent) => {
      if (!sent && activeThread.current === originalThread) onDraft(ask.text)
    })
    // 只在新请求到来时发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask?.key])
  const showEmpty = !threadId && t.messages.length === 0
  // 正文渐进扫光吐字期间消息区高度持续增长：用户贴底时以 60fps 跟随滚动，一旦向上翻看立即放手
  useEffect(() => {
    const scroller = list.current
    const content = msgsRef.current
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (stick.current) {
        scroller.scrollTop = scroller.scrollHeight
      } else {
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
        setAwayFromBottom(dist > 120)
        setScrolledUp(dist > 12)
      }
    })
    ro.observe(content)
    return () => ro.disconnect()
  }, [threadId, showEmpty, t.loading])
  const busy = !!t.streamingId || t.waiting
  const stop = () => void t.stop().catch((e: Error) => toast('没停下来', { tone: 'failed', body: e.message }))
  // 最后一条回复失败或被停下：重试；正常写完的：重新生成。都是重发它前面那条提问（带原来的上下文）。
  // 前面是批准后的系统消息时不重发更早的提问，免得把已执行的提案再提一遍
  const last = t.messages.at(-1)
  const asked = last?.role === 'steward' && last.status !== 'streaming' ? [...t.messages].reverse().find((m) => m.role !== 'steward') : undefined
  const retry = asked?.role === 'user' && !busy ? () => {
    if (!runtime?.device && last?.status !== 'stopped' && last?.status !== 'error') {
      void send(asked.text, { context: asked.context ?? [], attachments: [] })
      return
    }
    if (draft.trim() && draft !== asked.text) {
      toast('已保留当前草稿', { tone: 'waiting', body: '请先处理输入框中的内容，再重试。' })
      return
    }
    onDraft(asked.text)
    onContext(asked.context ?? [])
    toast('提问已放回输入框', { tone: 'waiting', body: '请核对已完成的操作，按需重新添加附件，确认后再发送。' })
  } : undefined
  // 设备会话：回话的是设备上的 Agent，提示语、等待态都用它的名字（docs/design/46 §6）
  const device = runtime?.device ? runtime : undefined
  const target = findTarget(device, talk?.devices ?? undefined)
  const who = device ? agentName(device.harness ?? '', target.agent) : undefined
  const tools = !talk ? (
    <RuntimePicker value={runtime} onChange={changeRuntime} />
  ) : threadId ? (
    device && <DeviceChip runtime={device} devices={talk.devices ?? undefined} />
  ) : (
    talk.devices && <TalkPicker value={draftRuntime} onChange={setDraftRuntime} devices={talk.devices} stewardName={name} onManage={talk.onManage} onOpen={talk.onOpen} />
  )
  const hint = device ? `让 ${who} 在${target.device ? ` ${target.device.displayName} ` : '设备'}上做点什么` : placeholder
  const [handoff, setHandoff] = useState<{ action: 'submit' | 'continue'; anchor: StewardMessage }>()
  const handoffs = useHandoffs(talk && t.thread?.id === threadId ? threadId : undefined)
  const { links } = handoffs
  const source = talk && threadId && t.thread?.id === threadId ? links.find((l) => l.to === threadId) : undefined
  const canShare = !!talk && !!threadId && t.thread?.id === threadId
  useEffect(() => { setHandoff(undefined) }, [threadId])
  const recovery = blocked && talk && talk.devices !== undefined && (
    <div role="status" className="stw-handoff-links stw-recovery">
      <span>{blocked}</span>
      {talk.onOpen && <button type="button" className="btn btn-sm" onClick={talk.onOpen}>刷新设备</button>}
      {canShare && !busy && last?.role === 'steward' && last.kind !== 'handover' && (
        <button type="button" className="btn btn-sm" onClick={() => setHandoff({ action: 'continue', anchor: last })}>换设备继续</button>
      )}
      <button type="button" className="btn btn-sm" onClick={talk.onManage}>管理设备</button>
    </div>
  )
  const composer = <>{recovery}<Composer key={threadId ?? 'new'} draft={draft} onDraft={onDraft} context={context} onContext={onContext} onSend={send} busy={busy} onStop={threadId && busy ? stop : undefined} autoFocus={autoFocus} globalMentions={globalMentions} placeholder={hint} tools={tools} who={who} /></>
  const emptyBody = typeof empty === 'function' ? empty((text, c) => void send(text, { context: c ?? context, attachments: [] })) : empty

  if (showEmpty && hero !== undefined)
    return (
      <div className={`stw-thread stw-thread-hero${className ? ` ${className}` : ''}`}>
        <div className="stw-hero">
          {hero}
          {composer}
          {emptyBody}
        </div>
      </div>
    )

  return (
    <div className={`stw-thread${className ? ` ${className}` : ''}`}>
      <div
        ref={list}
        className="stw-thread-list"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight
          stick.current = dist < 48
          setAwayFromBottom(dist > 120)
          setScrolledUp(dist > 12)
        }}
      >
        {t.error && !t.messages.length ? (
          <ErrorState error={t.error} onRetry={t.reload} compact />
        ) : t.loading && !t.messages.length ? (
          <ThreadSkeleton />
        ) : showEmpty ? (
          emptyBody
        ) : (
          <div ref={msgsRef} className="stw-msgs">
            {source && <div className="stw-handoff-links"><Link to={`/personal?thread=${encodeURIComponent(source.from)}`}>返回原会话</Link></div>}
            {t.messages.map((m) => (
              <Fragment key={m.id}>
                <MessageView
                  m={m}
                  proposals={t.proposals}
                  animate={!t.initialIds.has(m.id)}
                  showSuggestions={m.id === lastSteward}
                  isLatest={m.id === lastSteward}
                  onProposal={t.upsertProposal}
                  onPatch={(patch) => t.patchMessage(m.id, patch)}
                  onSuggest={(s, c) => void send(s, { context: c ?? context, attachments: [] })}
                  onRetry={m.id === last?.id ? retry : undefined}
                  onSubmit={canShare ? () => setHandoff({ action: 'submit', anchor: m }) : undefined}
                  onContinue={canShare && !busy ? () => setHandoff({ action: 'continue', anchor: m }) : undefined}
                />
                {canShare && <HandoffLinks links={links.filter((l) => l.from === threadId && l.message === m.id)} />}
              </Fragment>
            ))}
            {t.waiting && (
              <div className="stw-msg stw-msg-steward stw-in" aria-label={`${who ?? name}正在回复`}>
                {device ? (
                  <span className="stw-avatar stw-agent-avatar" data-live>
                    <AgentIcon harness={device.harness ?? ''} size={18} />
                  </span>
                ) : (
                  <Bee className="stw-avatar" state="think" calm size={30} />
                )}
                <div className="stw-msg-main">
                  <div className="stw-live" role="status">
                    <TypewriterGlint text={device ? '正在发到设备' : '正在读你的问题'} />
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="stw-thread-foot" data-scrolled-up={scrolledUp || undefined}>
        {canShare && (handoffs.error || handoffs.unsynced.length > 0) && !handoffs.saving && (
          <div className="stw-handoff-links" role="status">
            {handoffs.unsynced.length ? <>
              有 {handoffs.unsynced.length} 条回链还未同步
              <button type="button" className="btn btn-sm" onClick={() => void handoffs.sync(handoffs.unsynced[0]!)}>只同步回链</button>
            </> : <>
              未能读取交接记录
              <button type="button" className="btn btn-sm" onClick={handoffs.reload}>重试</button>
            </>}
          </div>
        )}
        {!showEmpty && (
          <button
            type="button"
            className="stw-to-bottom pressable"
            data-visible={awayFromBottom || undefined}
            aria-label="回到底部"
            title="回到底部"
            tabIndex={awayFromBottom ? 0 : -1}
            aria-hidden={!awayFromBottom}
            onClick={scrollToBottom}
          >
            <ArrowDown aria-hidden />
          </button>
        )}
        {composer}
      </div>
      {canShare && handoff?.anchor.threadId === threadId && handoff.action === 'submit' && (
        <SubmitToSpaceDialog origin={handoff.anchor} device={!!device} draft={submitDraft(replyText(handoff.anchor))} onClose={() => setHandoff(undefined)}
          onCreated={(space, requirement) => handoffs.sync({ from: threadId, message: handoff.anchor.id, space, requirement })} />
      )}
      {canShare && talk && handoff?.anchor.threadId === threadId && handoff.action === 'continue' && (
        <ContinueThreadDialog anchor={handoff.anchor} messages={t.messages} original={runtime} talk={talk}
          onClose={() => setHandoff(undefined)}
          onContinue={async (next) => {
            await handoffs.sync({ from: threadId, message: handoff.anchor.id, to: next.id })
            if (activeThread.current !== threadId) return
            setHandoff(undefined)
            onThreadCreated(next)
          }} />
      )}
    </div>
  )
}
