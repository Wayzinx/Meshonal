import { useEffect, useRef, useState } from 'react'
import { Activity, ArrowRightLeft, BookOpen, Brain, ChevronRight, CircleAlert, CircleCheck, CircleStop, Copy, CornerDownRight, FileCode, FilePlus2, FlaskConical, Forward, MoreHorizontal, RotateCcw, ThumbsDown, ThumbsUp } from 'lucide-react'
import type { Proposal, StewardContextRef, StewardDelegation, StewardMessage } from '@meshonal/core'
import { useSource } from '../../api'
import { Bee } from '../mascot'
import { normReceipt, ReceiptRail, ResendButton } from '../receipt'
import { Link } from '../../lib/router'
import { personalSteward, spacePath } from '../../lib/space'
import { GitBranch } from 'lucide-react'
import { openReplay, ReplaySpace } from './replay-link'
import { stewardAction } from '../../lib/actions'
import { useStewardName } from '../../lib/steward-name'
import { Menu, TypewriterGlint, toast, type MenuItem } from '../ui'
import { hm, replyError } from './fmt.js'
import { StewardBlocks } from './blocks'
import { CitationList, StewardText } from './citation'
import { plainWithSources, stripTrailingCitationBlock } from './cite-text'
import { fmtElapsedSecs, resolveLivePhase } from './live-phase'
import { ProposalCard } from './proposal-card'
import { useSmoothStream } from './smooth-stream'
import { agentName } from './talk'
import { AgentIcon } from './talk-picker'
import { ActivityGroup } from './tool-card'
import { StewardTraceDrawer } from './trace-drawer'

// 记录每条流式消息中在工具调用前就已存在的过渡句（如「我去查一下。」），避免切换视图后丢失顺序判断
const preambleByMsg = new Map<string, string>()
const TEXT_GROWING_WINDOW_MS = 1800

const DOWN_REASONS = [
  { id: 'wrong', label: '答错了' },
  { id: 'missed', label: '没答到点' },
  { id: 'verbose', label: '太啰嗦' },
  { id: 'bad_action', label: '操作不对' },
]

/** 底栏反馈与次级操作：默认只保留最常用的复制 / 赞 / 踩 / 重试；Markdown、轨迹、沉淀回归用例收进「···」渐进菜单。 */
function Feedback({
  m,
  onPatch,
  device,
  onRetry,
  onActiveChange,
}: {
  m: StewardMessage
  onPatch: (patch: Partial<StewardMessage>) => void
  device?: boolean
  onRetry?: () => void
  onActiveChange?: (active: boolean) => void
}) {
  const ds = useSource()
  const down = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [traceOpen, setTraceOpen] = useState(false)
  const [replay, setReplay] = useState(false)
  const startReplay = () => personalSteward(location.pathname) ? setReplay(true) : openReplay(m.threadId, m.id)
  useEffect(() => {
    onActiveChange?.(menu || moreOpen || traceOpen || replay)
  }, [menu, moreOpen, traceOpen, replay, onActiveChange])
  const rate = async (rating: 'up' | 'down', reason?: string) => {
    const prev = m.feedback
    onPatch({ feedback: { rating, reason, at: new Date().toISOString() } })
    try {
      await ds.stewardFeedback(m.id, { rating, reason })
      if (rating === 'down') toast('谢谢反馈', { body: '可点右侧「沉淀为回归用例」把这条直接加入管家基准套件' })
    } catch (e) {
      onPatch({ feedback: prev })
      toast('反馈没有送达', { tone: 'failed', body: (e as Error).message })
    }
  }
  const openExport = () => setTraceOpen(true)
  // 默认复制成能直接转发的纯文本（来源列在末尾）；也可以原样复制 Markdown
  const copy = async (markdown?: boolean) => {
    try {
      await navigator.clipboard.writeText(markdown ? m.text : plainWithSources(m.text, m.citations, location.origin))
      toast(markdown ? '已复制 Markdown' : '已复制', { tone: 'success', duration: 2000 })
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }
  const r = m.feedback?.rating
  const moreItems: MenuItem[] = [
    { id: 'copy-md', label: '复制为 Markdown', icon: FileCode, onSelect: () => void copy(true) },
    { id: 'lab', label: '回放实验', description: '查看上下文、修改并对比 Agent', icon: GitBranch, onSelect: startReplay },
    ...(!device
      ? [
          { id: 'trace', label: '查看轨迹（Token / Span）', icon: Activity, separator: true, onSelect: () => setTraceOpen(true) },
          { id: 'export', label: '沉淀为回归用例', icon: FlaskConical, onSelect: openExport },
        ]
      : []),
  ]
  return (
    <div className="stw-msg-actions">
      <button type="button" className="btn btn-ghost btn-icon btn-sm" title="复制（纯文本，附来源）" aria-label="复制" onClick={() => void copy()}>
        <Copy />
      </button>
      {!device && (
        <>
          <button type="button" className="btn btn-ghost btn-icon btn-sm" title="有帮助" aria-label="有帮助" aria-pressed={r === 'up'} onClick={() => void rate('up')}>
            <ThumbsUp />
          </button>
          <button ref={down} type="button" className="btn btn-ghost btn-icon btn-sm" title="没帮助" aria-label="没帮助" aria-pressed={r === 'down'} aria-haspopup="menu" onClick={() => setMenu(true)}>
            <ThumbsDown />
          </button>
        </>
      )}
      {onRetry && (
        <button type="button" className="btn btn-ghost btn-icon btn-sm" title="重新生成（把上一个问题再问一次）" aria-label="重新生成" onClick={onRetry}>
          <RotateCcw />
        </button>
      )}
      <button ref={more} type="button" className="btn btn-ghost btn-icon btn-sm" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen(true)}>
        <MoreHorizontal />
      </button>
      {!device && r === 'down' && m.feedback?.reason && (
        <>
          <span className="faint">{DOWN_REASONS.find((x) => x.id === m.feedback?.reason)?.label ?? m.feedback.reason}</span>
          <button type="button" className="btn btn-xs" onClick={openExport}>
            <FlaskConical /> 沉淀为回归用例
          </button>
        </>
      )}
      <Menu open={moreOpen} onClose={() => setMoreOpen(false)} anchor={more} ariaLabel="更多操作" items={moreItems} />
      {replay && <ReplaySpace threadId={m.threadId} messageId={m.id} onClose={() => setReplay(false)} />}
      {!device && (
        <>
          <Menu open={menu} onClose={() => setMenu(false)} anchor={down} ariaLabel="哪里不好" items={DOWN_REASONS.map((x, i) => ({ id: x.id, label: x.label, section: i === 0 ? '哪里不好' : undefined, checked: m.feedback?.reason === x.id, onSelect: () => void rate('down', x.id) }))} />
          <StewardTraceDrawer note={DOWN_REASONS.find((x) => x.id === m.feedback?.reason)?.label} messageId={traceOpen ? m.id : undefined} onReplay={() => { setTraceOpen(false); startReplay() }} onClose={() => setTraceOpen(false)} />
        </>
      )}
    </div>
  )
}

/**
 * 回复进行中的极简单行光学显影状态（Codex 风格）：仅在没有活动组承接且正文未在吐字时出现，
 * 图标与缩进与活动组触发行完全对齐，不与上方活动组或流式光标重复刷屏。
 */
function LiveStatus({ m }: { m: StewardMessage }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const running = [...(m.tools ?? [])].reverse().find((t) => t.ok === undefined)
  const label = running ? `正在${stewardAction(running).full}` : '正在思考'
  const secs = Math.max(0, Math.round((now - Date.parse(m.at)) / 1000))
  return (
    <div className="stw-live" role="status">
      <span className="stw-live-icon" aria-hidden>
        <Brain />
      </span>
      <TypewriterGlint text={label} triggerKey={running?.id ?? label} />
      {secs > 0 && <span className="stw-live-secs num">{fmtElapsedSecs(secs)}</span>}
    </div>
  )
}

export interface MessageViewProps {
  m: StewardMessage
  proposals: Record<string, Proposal>
  /** 新到的消息淡入上移 160ms；首屏已有的不播。 */
  animate?: boolean
  /** 只给最后一条管家回复显示后续建议。 */
  showSuggestions?: boolean
  /** 最新一条管家回复：底栏默认轻度可见，其余历史消息默认静默隐藏至悬停 / 聚焦。 */
  isLatest?: boolean
  onProposal: (p: Proposal) => void
  onPatch: (patch: Partial<StewardMessage>) => void
  /** 追问；ctx 给了就用它作这条消息的上下文（候选块点选）。 */
  onSuggest: (text: string, ctx?: StewardContextRef[]) => void
  /** 只给最后一条回复：重发前面那条提问（失败 / 停下时叫「重试」，写完了叫「重新生成」）。 */
  onRetry?: () => void
  /** 个人回复：把这条提交到空间（docs/design/46 §4）。 */
  onSubmit?: () => void
  onContinue?: () => void
}

/**
 * 转给 Lead 或节点的回执（docs/design/26 §4、46 §10）：已发出 → 已接手 → 已回复；
 * 不确定时写明"可能已送达，重发前先看一眼"，由人决定重发。
 */
function Delegation({ d: initial }: { d: StewardDelegation }) {
  const ds = useSource()
  const [d, setD] = useState(initial)
  useEffect(() => setD(initial), [initial])
  const status = normReceipt(d.status)
  const { node } = d
  const room = spacePath(d.spaceId, node
    ? `/run/${encodeURIComponent(node.runId)}?node=${encodeURIComponent(node.nodeId)}&dtab=session`
    : `/req/${encodeURIComponent(d.requirementId)}?tab=chat`)
  const roomName = node ? '节点会话' : '群聊'
  return (
    <div className={`stw-delegation st-${status}`}>
      <Forward aria-hidden />
      <div className="stw-delegation-main">
        <div className="stw-delegation-head">
          <span>
            {node ? <>已转给节点 <Link to={room}>{node.title}</Link></> : <>已转达 <Link to={room} className="mono">{d.requirementId}</Link> 的 Lead</>}
          </span>
          <ReceiptRail status={d.status} kind="relay" compact />
        </div>
        {status === 'replied' && d.reply && <p className="stw-delegation-reply">{d.reply}</p>}
        {status === 'refused' && d.reply && <span className="faint">{d.reply}</span>}
        {(status === 'uncertain' || status === 'expired') && (
          <div className="stw-delegation-act">
            <span className="faint">{status === 'uncertain' ? `可能已送达，重发前请先看${roomName}。` : '30 分钟没有人接手。'}</span>
            <ResendButton
              status={d.status}
              what="这条转达"
              roomHref={room}
              roomName={roomName}
              onResend={async (reason) => {
                setD(await ds.resendDelegation(d.messageId, reason))
                toast('已重发转达', { body: `${node ? `节点「${node.title}」` : `${d.requirementId} 的 Lead `}回复后会出现在这里。` })
              }}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** 一条消息：用户气泡；管家回复依次是活动摘要组（思考+工具）→ 正文（[n] 引用）→ 提案卡 → 最多 3 条后续建议。 */
export function MessageView({ m, proposals, animate, showSuggestions, isLatest, onProposal, onPatch, onSuggest, onRetry, onSubmit, onContinue }: MessageViewProps) {
  const name = useStewardName()
  const [footOpen, setFootOpen] = useState(false)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  if (m.role === 'user')
    return (
      <div className={`stw-msg stw-msg-user${animate ? ' stw-in' : ''}`} data-steward-anchor={m.id}>
        {m.author?.type === 'human' && <span className="faint num">{m.author.id}</span>}
        <div className="stw-bubble">{m.text}</div>
        {m.status === 'error' && (
          <span className="stw-msg-err">
            <CircleAlert aria-hidden />
            没发出去：{m.error}
          </span>
        )}
      </div>
    )
  // 系统消息：批准的提案执行完回到会话的那一行，管家紧接着往下说
  if (m.role === 'system') {
    const failed = (m.proposalIds ?? []).some((id) => proposals[id]?.results?.some((r) => !r.ok))
    return (
      <div className={`stw-msg stw-msg-system${failed ? ' is-failed' : ''}${animate ? ' stw-in' : ''}`} data-steward-anchor={m.id}>
        {failed ? <CircleAlert aria-hidden /> : <CircleCheck aria-hidden />}
        <span className="stw-msg-system-text">{m.text}</span>
        <span className="faint num">{hm(m.at)}</span>
      </div>
    )
  }
  const live = m.status === 'streaming'
  const tools = m.tools ?? []
  const hasActivity = Boolean(m.thinking) || tools.length > 0
  const hasRunningTool = tools.some((t) => t.ok === undefined)

  // 追踪正文是否“正在持续增长”与“是否在工具调用之前就已经存在”（过渡句）
  const prevRef = useRef({ id: m.id, text: m.text, toolCount: tools.length, seenTextAfterTools: false })
  const [textGrowing, setTextGrowing] = useState(false)
  const growTimer = useRef<ReturnType<typeof setTimeout>>(undefined)

  if (prevRef.current.id !== m.id) {
    prevRef.current = { id: m.id, text: m.text, toolCount: tools.length, seenTextAfterTools: false }
  }
  const prev = prevRef.current
  const textChanged = m.text !== prev.text
  const textGrew = m.text.length > prev.text.length
  const toolsGrew = tools.length > prev.toolCount

  if (!live) {
    preambleByMsg.delete(m.id)
  } else {
    if (textChanged && preambleByMsg.get(m.id) !== m.text) {
      preambleByMsg.delete(m.id)
    }
    if (textGrew && tools.length > 0 && !hasRunningTool) {
      prev.seenTextAfterTools = true
    }
    if (m.text.trim() && (hasRunningTool || (toolsGrew && !textChanged))) {
      preambleByMsg.set(m.id, m.text)
      if (preambleByMsg.size > 60) {
        const first = preambleByMsg.keys().next().value
        if (first !== undefined) preambleByMsg.delete(first)
      }
    }
  }
  prev.text = m.text
  prev.toolCount = tools.length

  const lastSeenTextLen = useRef({ id: m.id, len: m.text.length })
  useEffect(() => {
    if (lastSeenTextLen.current.id !== m.id) {
      lastSeenTextLen.current = { id: m.id, len: m.text.length }
    }
    if (!live || !m.text || hasRunningTool || preambleByMsg.get(m.id) === m.text) {
      clearTimeout(growTimer.current)
      lastSeenTextLen.current.len = m.text.length
      setTextGrowing(false)
      return
    }
    if (m.text.length > lastSeenTextLen.current.len) {
      lastSeenTextLen.current.len = m.text.length
      clearTimeout(growTimer.current)
      setTextGrowing(true)
      growTimer.current = setTimeout(() => setTextGrowing(false), TEXT_GROWING_WINDOW_MS)
    } else if (m.text.length < lastSeenTextLen.current.len) {
      lastSeenTextLen.current.len = m.text.length
    }
  }, [live, m.id, m.text, hasRunningTool])

  useEffect(() => () => clearTimeout(growTimer.current), [])

  const streamTarget = live ? m.text : stripTrailingCitationBlock(m.text)
  const stream = useSmoothStream({
    id: m.id,
    text: streamTarget,
    live,
    animateFromStart: Boolean(animate),
    snapNow: m.status === 'error' || m.status === 'stopped',
  })

  const phase = resolveLivePhase({
    live,
    text: m.text,
    hasThinking: Boolean(m.thinking),
    toolCount: tools.length,
    hasRunningTool,
    textGrowing: textGrowing || stream.sweeping,
    preambleText: preambleByMsg.get(m.id),
    seenTextAfterTools: prev.seenTextAfterTools,
  })
  const latest = isLatest ?? showSuggestions
  const footPinned = footOpen || sourcesOpen || m.feedback?.rating === 'down'
  const citations = m.citations ?? []
  const canRetry = Boolean(onRetry && !(m.proposalIds ?? []).length)
  const delegations = m.delegations ?? []
  // 设备会话里回话的是设备上的 Agent，不是管家（docs/design/46 §6）
  const device = m.author?.type === 'agent' && m.author.role === 'device' ? m.author : undefined
  const error = replyError(m.error, device?.harness)
  const activityNode = hasActivity ? (
    <ActivityGroup thinking={m.thinking} tools={tools} live={live} active={phase.activityActive} since={m.at} />
  ) : null
  const textNode = stream.text ? (
    <StewardText
      text={stream.text}
      citations={m.citations}
      chunks={stream.chunks}
      revealing={stream.revealing}
      sweeping={stream.sweeping}
      streaming={phase.showTextCaret}
      preamble={phase.textBeforeActivity}
      stripCitations={false}
    />
  ) : null
  return (
    <article
      className={`stw-msg stw-msg-steward${animate ? ' stw-in' : ''}`}
      data-steward-anchor={m.id}
      data-latest={latest || undefined}
      aria-busy={live}
    >
      {/* 历史消息完全静止；流式回复时克制呈现思考表情，不抢正文与扫光焦点 */}
      {device ? (
        <span className="stw-avatar stw-agent-avatar" data-live={live || undefined}>
          <AgentIcon harness={device.harness} size={18} />
        </span>
      ) : (
        <Bee className="stw-avatar" state={live ? 'think' : m.status === 'error' ? 'failed' : 'idle'} still={!live} calm={live} size={30} />
      )}
      <div className="stw-msg-main">
        <div className="stw-msg-meta">
          <span className="stw-msg-who">{device ? agentName(device.harness) : name}</span>
          {device?.model && <span className="faint mono">{device.model}</span>}
          <span className="faint num">{hm(m.at)}</span>
          {m.offline && <span className="stw-tag">规则回复</span>}
        </div>
        {phase.textBeforeActivity ? (
          <>
            {textNode}
            {activityNode}
          </>
        ) : (
          <>
            {activityNode}
            {textNode}
          </>
        )}
        {(m.blocks ?? []).length > 0 && <StewardBlocks blocks={m.blocks!} onAsk={onSuggest} />}
        {(m.status === 'error' || m.status === 'stopped') && (
          <div className="stw-msg-end">
            {m.status === 'error' ? (
              <p className="stw-msg-err">
                <CircleAlert aria-hidden />
                {error ?? '回复中断了'}
              </p>
            ) : (
              <p className="stw-msg-stopped">
                <CircleStop aria-hidden />
                {error ? `已停止：${error}` : '已停止'}
              </p>
            )}
            {onContinue && <button type="button" className="btn btn-sm" onClick={onContinue}><ArrowRightLeft aria-hidden />带上下文继续</button>}
            {onRetry && (
              <button type="button" className="btn btn-sm" onClick={onRetry}>
                <RotateCcw aria-hidden />
                重试
              </button>
            )}
          </div>
        )}
        {delegations.map((d) => (
          <Delegation key={d.messageId} d={d} />
        ))}
        {(m.proposalIds ?? []).map((id) => (proposals[id] ? <ProposalCard key={id} proposal={proposals[id]!} onChange={onProposal} animate={live || animate} /> : null))}
        {phase.showLiveStatus && <LiveStatus m={m} />}
        {(m.status === 'stopped' || m.status === 'error') && <Feedback m={m} onPatch={onPatch} device={!!device} onActiveChange={setFootOpen} />}
        {(!m.status || m.status === 'done') && !stream.revealing && (
          <>
            <div className="stw-msg-foot" data-pinned={footPinned || undefined}>
              <Feedback m={m} onPatch={onPatch} device={!!device} onRetry={canRetry ? onRetry : undefined} onActiveChange={setFootOpen} />
              {onContinue && (!!m.text.trim() || !!m.blocks?.length) && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={onContinue} title="选择新设备或 Agent，核对内容后新建会话">
                  <ArrowRightLeft aria-hidden />带上下文继续
                </button>
              )}
              {onSubmit && (!!m.text.trim() || !!m.blocks?.length) && (
                <button type="button" className="btn btn-ghost btn-sm" title="核对分享内容，再创建需求或启动流水线" onClick={onSubmit}>
                  <FilePlus2 aria-hidden />
                  提交到空间
                </button>
              )}
              {citations.length > 0 && (
                <button
                  type="button"
                  className="stw-sources-toggle pressable"
                  aria-expanded={sourcesOpen}
                  onClick={() => setSourcesOpen((v) => !v)}
                >
                  <BookOpen aria-hidden />
                  <span className="num">{citations.length} 个来源</span>
                  <ChevronRight className="stw-sources-chev" aria-hidden />
                </button>
              )}
            </div>
            {citations.length > 0 && (
              <div className="expand stw-sources-expand" data-open={sourcesOpen} inert={!sourcesOpen}>
                <div>
                  <CitationList citations={citations} />
                </div>
              </div>
            )}
          </>
        )}
        {showSuggestions && !live && !stream.revealing && (m.suggestions ?? []).length > 0 && <FollowUps items={m.suggestions!} onPick={onSuggest} />}
      </div>
    </article>
  )
}

/** 后续建议：点了直接发出（页头建议是"预填"，这里是接着问）。 */
function FollowUps({ items, onPick }: { items: string[]; onPick: (t: string) => void }) {
  return (
    <div className="suggest-row stw-followups" aria-label="接着问">
      {items.slice(0, 3).map((s) => (
        <button key={s} type="button" className="suggest-chip pressable" onClick={() => onPick(s)}>
          <CornerDownRight aria-hidden />
          <span className="truncate">{s}</span>
        </button>
      ))}
    </div>
  )
}
