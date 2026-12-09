import { useEffect, useRef, useState } from 'react'
import { Brain, ChevronRight, type LucideIcon } from 'lucide-react'
import type { StewardToolCall } from '@meshonal/core'
import { groupActions, stewardAction, type Action, type ActionGroup } from '../../lib/actions'
import { useStewardName } from '../../lib/steward-name'
import { ActionRow, actionIcon } from '../action-row'
import { TypewriterGlint } from '../ui'
import { fmtElapsedSecs } from './live-phase'
import './cards.css'

/** 工具结果常是一段 JSON 文本：先解析再缩进，不然显示成一整行带转义的字符串；太长的只留开头。 */
const json = (v: unknown) => {
  let value = v
  if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
    try {
      value = JSON.parse(v)
    } catch {
      // 不是完整 JSON，原样显示
    }
  }
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return text.length > 6000 ? `${text.slice(0, 6000)}\n…（共 ${text.length} 字，只显示开头）` : text
}

function Raw({ tool }: { tool: StewardToolCall }) {
  return (
    <>
      <div className="section-label">输入</div>
      <pre className="stw-pre">{json(tool.input)}</pre>
      {tool.output !== undefined && (
        <>
          <div className="section-label">返回</div>
          <pre className="stw-pre">{json(tool.output)}</pre>
        </>
      )}
      {tool.ok === false && tool.summary && <p className="stw-tool-err">{tool.summary}</p>}
    </>
  )
}

type ToolState = 'running' | 'done' | 'failed' | 'stopped'

const groupState = (items: StewardToolCall[], action: Action, live?: boolean): ToolState =>
  items.some((t) => t.ok === undefined) ? (live ? 'running' : 'stopped') : action.ok === false ? 'failed' : 'done'

const spaced = (s: string) => (/^[A-Za-z0-9./_-]/.test(s) ? ` ${s}` : s)

interface ActivityBucket {
  key: string
  count: number
  sample: Action
}

function bucketKey(t: StewardToolCall, a: Action): string {
  if (t.tool === 'read_file') return 'read_file'
  if (a.verb === '读取') return 'read'
  if (a.verb === '查看') return 'view'
  if (a.verb === '核对') return 'check'
  if (a.kind === 'search') return 'search'
  if (a.kind === 'knowledge') return 'knowledge'
  if (t.tool === 'propose') return 'propose'
  if (a.kind === 'edit') return 'edit'
  if (a.kind === 'command') return 'command'
  if (a.kind === 'web') return 'web'
  if (a.kind === 'delegate') return 'delegate'
  if (a.verb === '绘制') return 'viz'
  return 'other'
}

/** 动词短语：首段跟在「已」后不加「了」（已检索知识库），后续段加「了」更自然（已查看 2 项、检索了知识库）。 */
function bucketPhrase(b: ActivityBucket, first: boolean, singleTotal: boolean): string {
  const { key, count: n, sample } = b
  const le = first ? '' : '了'
  switch (key) {
    case 'read_file':
      if (n === 1 && singleTotal && sample.target) return `读取${spaced(sample.target)}`
      return n === 1 ? `读取${le}文件` : `读取 ${n} 个文件`
    case 'read':
      if (n === 1 && singleTotal && sample.target) return `读取${spaced(sample.target)}`
      return n === 1 ? `读取 1 项` : `读取 ${n} 项`
    case 'view':
      if (n === 1 && singleTotal && sample.target) return `查看${spaced(sample.target)}`
      return `查看 ${n} 项`
    case 'check':
      if (n === 1 && singleTotal && sample.target) return `核对${spaced(sample.target)}`
      return `核对 ${n} 项`
    case 'search':
      if (n === 1 && singleTotal && sample.target) return `${sample.verb}${spaced(sample.target)}`
      return n === 1 ? `搜索${le}内容` : `搜索 ${n} 次`
    case 'knowledge':
      return n === 1 ? `检索${le}知识库` : `检索 ${n} 次知识库`
    case 'propose':
      return n === 1 ? `起草${le}提案` : `起草 ${n} 份提案`
    case 'edit':
      return n === 1 ? `修改${le}文件` : `修改 ${n} 个文件`
    case 'command':
      return n === 1 ? `运行${le}命令` : `运行 ${n} 条命令`
    case 'web':
      return n === 1 ? `访问${le}网页` : `访问 ${n} 个网页`
    case 'delegate':
      return n === 1 ? `转达${le} Lead` : `转达 ${n} 次`
    case 'viz':
      return `绘制${le}视图`
    default:
      if (n === 1 && singleTotal && sample.target) return `调用${spaced(sample.target)}`
      return `调用 ${n} 个工具`
  }
}

function summarizeActivity(tools: StewardToolCall[], hasThinking: boolean): { text: string; icon: LucideIcon } {
  if (!tools.length) return { text: '已思考', icon: Brain }
  const map = new Map<string, ActivityBucket>()
  for (const t of tools) {
    const a = stewardAction(t)
    const k = bucketKey(t, a)
    const cur = map.get(k)
    if (cur) cur.count++
    else map.set(k, { key: k, count: 1, sample: a })
  }
  const buckets = [...map.values()]
  const singleTotal = tools.length === 1
  const dominant = buckets.reduce((best, cur) => (cur.count > best.count ? cur : best), buckets[0]!)
  const icon = actionIcon(dominant.sample)
  if (buckets.length === 1) {
    const body = bucketPhrase(buckets[0]!, true, singleTotal)
    return { text: hasThinking ? `已思考并${body}` : `已${body}`, icon }
  }
  const head = buckets
    .slice(0, 2)
    .map((b, i) => bucketPhrase(b, i === 0, false))
    .join('、')
  const tail = buckets.length > 2 ? `等 ${tools.length} 项` : ''
  return { text: `已${head}${tail}`, icon }
}

/**
 * 管家动作清单（docs/design/25 §1）：一行一个动作"动词 + 对象 + 结果"，连续调用同一个工具合并成 ×N；
 * 点开看原始输入 / 输出。
 */
export function ToolList({ tools, live }: { tools: StewardToolCall[]; live?: boolean }) {
  const name = useStewardName()
  const [open, setOpen] = useState<string | undefined>()
  const groups = groupActions(tools, stewardAction, (t) => t.tool)
  return (
    <ul className="act-list stw-tools" aria-label={`${name}查了什么`}>
      {groups.map(({ action, items }) => {
        const state = groupState(items, action, live)
        const ms = items.reduce((n, t) => n + (t.ms ?? 0), 0)
        const id = items[0]!.id
        return (
          <ActionRow key={id} action={action} count={items.length} state={state} ms={ms} animate={live} open={open === id} onToggle={() => setOpen((v) => (v === id ? undefined : id))}>
            {items.map((t) => (
              <Raw key={t.id} tool={t} />
            ))}
          </ActionRow>
        )
      })}
    </ul>
  )
}

export interface ActivityGroupProps {
  thinking?: string
  tools?: StewardToolCall[]
  /** 回复仍在流式生成中（用于判断未返回的工具是 running 还是 stopped）。 */
  live?: boolean
  /** 活动组正在实时推进（尚无正式正文或有工具执行中）；完成后自动安静收拢为单行摘要。 */
  active?: boolean
  /** 整条回复开始时间（ISO），用于在进行态同一行安静展示已耗时，避免拆出第二行状态。 */
  since?: string
}

/**
 * Codex 风格渐进式活动摘要组：将思考摘要与工具调用收敛为一行可折叠触发器。
 * 折叠态只留安静摘要；运行中采用左向右打字机同步高光，只在出错时温和预览 1 条失败步骤；
 * 展开态呈现柔和聚焦胶囊与 1px 左侧细竖引导线的步骤树。
 */
export function ActivityGroup({ thinking, tools = [], live, active = live, since }: ActivityGroupProps) {
  const name = useStewardName()
  const [open, setOpen] = useState(false)
  const [peekOpenId, setPeekOpenId] = useState<string | undefined>()
  const wasActive = useRef(Boolean(active))
  const [justSettled, setJustSettled] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active || !since) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active, since])

  useEffect(() => {
    if (active) {
      wasActive.current = true
      setJustSettled(false)
    } else if (wasActive.current) {
      wasActive.current = false
      setJustSettled(true)
    }
  }, [active])

  const groups = groupActions(tools, stewardAction, (t) => t.tool)
  const runningTool = [...tools].reverse().find((t) => t.ok === undefined)
  const runningAction = runningTool ? stewardAction(runningTool) : undefined
  const failedGroup = [...groups].reverse().find((g) => g.action.ok === false)
  // 仅在步骤失败时折叠态主动露出 1 条异常预览；正常步骤间思考保持安静单行不上下跳动
  const peekGroup: ActionGroup<StewardToolCall> | undefined = failedGroup
  const lastPeek = useRef<ActionGroup<StewardToolCall> | undefined>(undefined)
  if (peekGroup) lastPeek.current = peekGroup

  if (!thinking && tools.length === 0) return null

  const failedCount = tools.filter((t) => t.ok === false).length
  const stoppedCount = !live ? tools.filter((t) => t.ok === undefined).length : 0
  const { text: summary, icon: SummaryIcon } = summarizeActivity(tools, Boolean(thinking))
  const activeLabel = runningAction
    ? `正在${runningAction.verb}${runningAction.target ? ` ${runningAction.target}` : ''}`
    : '正在思考'
  const TriggerIcon = active ? (runningAction ? actionIcon(runningAction) : Brain) : SummaryIcon
  const showPeek = Boolean(active && !open && peekGroup)
  const displayPeek = peekGroup ?? lastPeek.current
  const peekId = displayPeek?.items[0]?.id
  const elapsedSecs = active && since ? Math.max(0, Math.round((now - Date.parse(since)) / 1000)) : 0
  const showStepCount = active && tools.length > (runningAction ? 1 : 0)

  return (
    <div
      className="stw-activity"
      data-live={active || undefined}
      data-open={open || undefined}
      data-failed={!active && failedCount > 0 ? true : undefined}
    >
      <button
        type="button"
        className="stw-act-trigger pressable"
        aria-expanded={open}
        aria-label={`${name}活动过程：${active ? activeLabel : summary}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="stw-act-icon" aria-hidden>
          <TriggerIcon />
        </span>
        {active ? (
          <TypewriterGlint text={activeLabel} triggerKey={runningTool?.id ?? activeLabel} className="stw-act-label" />
        ) : (
          <span className={`truncate stw-act-label${justSettled ? ' codex-reveal-once' : ''}`}>
            {summary}
          </span>
        )}
        {!active && failedCount > 0 && <span className="stw-act-fail num">· {failedCount} 项失败</span>}
        {!active && failedCount === 0 && stoppedCount > 0 && <span className="stw-act-muted">· 未完成</span>}
        {showStepCount && <span className="stw-act-count num">{tools.length} 步</span>}
        {elapsedSecs > 0 && <span className="stw-act-elapsed num">{fmtElapsedSecs(elapsedSecs)}</span>}
        <ChevronRight className="stw-act-chev" aria-hidden />
      </button>

      {/* 运行中且折叠：仅在出现失败步骤时温和预览 1 条，回复结束自动平滑收拢 */}
      {displayPeek && peekId && (
        <div className="expand stw-act-expand" data-open={showPeek}>
          <div>
            <div className="stw-act-tree stw-act-peek">
              <ul className="act-list" aria-label="最新步骤">
                <ActionRow
                  key={peekId}
                  action={displayPeek.action}
                  count={displayPeek.items.length}
                  state={groupState(displayPeek.items, displayPeek.action, live)}
                  ms={displayPeek.items.reduce((n, t) => n + (t.ms ?? 0), 0)}
                  animate={live}
                  open={peekOpenId === peekId}
                  onToggle={() => setPeekOpenId((v) => (v === peekId ? undefined : peekId))}
                >
                  {displayPeek.items.map((t) => (
                    <Raw key={t.id} tool={t} />
                  ))}
                </ActionRow>
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* 展开态：1px 左侧细竖引导线的干净步骤树 */}
      <div className="expand stw-act-expand" data-open={open}>
        <div>
          <div className="stw-act-tree">
            {thinking && (
              <div className="stw-act-thought">
                <span className="stw-act-thought-icon" aria-hidden>
                  <Brain />
                </span>
                <p className="stw-act-thought-text">{thinking}</p>
              </div>
            )}
            {tools.length > 0 && <ToolList tools={tools} live={live} />}
          </div>
        </div>
      </div>
    </div>
  )
}

/** 统一 diff：+ 绿、- 红、@@ 中性；只读。 */
export function DiffView({ diff, maxHeight = 260 }: { diff: string; maxHeight?: number }) {
  // 去掉 git 的元信息行（diff --git / index / 临时文件名），文件名由调用方单独显示
  const lines = diff.replace(/\n$/, '').split('\n').filter((l) => !/^(diff --git |index [0-9a-f]+\.\.[0-9a-f]+|--- a\/before|\+\+\+ b\/after)/.test(l))
  return (
    <pre className="stw-diff" style={{ maxHeight }} aria-label="改动预览">
      {lines.map((l, i) => {
        const t = l.startsWith('+++') || l.startsWith('---') ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx'
        return (
          <span key={i} className="stw-diff-line" data-t={t}>
            {l || ' '}
          </span>
        )
      })}
    </pre>
  )
}
