import type { NeedItem, NeedKind, Proposal, RequirementOutcome, RequirementSummary, Risk, RiskKind, RunSpark } from '../api.js'
import type { RequirementGoalView } from '../goals/types.js'
import type { AttentionItem } from '../interfaces.js'
import type { RequirementId, SpaceMember } from '../types.js'
import { acceptanceLabel, basisWarning, releaseLabel, requirementPhase } from './outcome.js'

/**
 * 「需要我处理」的唯一口径（docs/design/48 §4）。本文件只有纯函数、没有 Node 依赖，前端演示数据也用它。
 * 一件事只出现一次：同一次运行卡住时，待办、失败、风险说的是同一件事，取最能直接处理的那条。
 */
export type NeedRequirement = Pick<RequirementSummary, 'id' | 'title' | 'status' | 'owner' | 'updatedAt' | 'outcome' | 'primaryRunId'> & {
  goal?: Pick<RequirementGoalView, 'drive'>
  /** 按开始时间升序；只看最后一次。 */
  recentRuns?: Array<Pick<RunSpark, 'runId' | 'status' | 'startedAt' | 'kind'>>
}

export interface NeedsInput {
  requirements: NeedRequirement[]
  /** 还没回答的待办。 */
  attention: AttentionItem[]
  /** 空间总管的提案；只取待批准的。 */
  proposals?: Proposal[]
  /** 还开着的风险（稍后提醒、已忽略的不要传进来）。 */
  risks?: Risk[]
  members?: SpaceMember[]
  now?: Date
}

const DAY = 86_400_000
const RANK: Record<NeedKind, number> = { attention: 0, failure: 1, proposal: 2, acceptance: 3, risk: 4 }
/** 这几类风险只是在解释"为什么卡住"，那次运行已经在清单里时不再单列一条。 */
const EXPLAINS_STUCK: ReadonlySet<RiskKind> = new Set(['stalled', 'repeat-failure', 'review-stuck', 'gate-failed'])
const RISK_ACTION: Partial<Record<RiskKind, string>> = { budget: '调整预算', regression: '看成绩单', 'defect-escape': '看缺陷', knowledge: '看知识库' }

const e = encodeURIComponent
const runHref = (runId: string, nodeId?: string) => `/run/${e(runId)}${nodeId ? `?node=${e(nodeId)}` : ''}`
/** 风险的依据带着空间前缀，清单里统一用空间内路径。 */
const inSpace = (href: string) => href.replace(/^\/s\/[^/?#]+(?=[/?#]|$)/, '') || '/'

/** 需求负责人；没写负责人、或者事情不挂在某个需求上时，归空间负责人，不能谁都不派。 */
const responsible = (members: SpaceMember[], requirementOwner?: string): string[] =>
  requirementOwner ? [requirementOwner] : members.filter((member) => member.role === 'owner').map((member) => member.id)

/**
 * 待办派给谁：写了 assignees 就用它；否则按节点职责找成员；这项职责没人承担时转给负责人，
 * 免得负责人按"派给我"筛选时漏掉自己需求上唯一的卡点。
 */
export function attentionAssignees(item: Pick<AttentionItem, 'assignees' | 'owner'>, members: SpaceMember[], requirementOwner?: string): { ids: string[]; fallback: boolean } {
  if (item.assignees?.length) return { ids: item.assignees, fallback: false }
  const byDuty = item.owner ? members.filter((member) => member.duties?.includes(item.owner!)).map((member) => member.id) : []
  if (byDuty.length) return { ids: byDuty, fallback: false }
  const ids = responsible(members, requirementOwner)
  return { ids, fallback: ids.length > 0 }
}

/** Lead 正在自己想办法（派活、等结果、排队下一轮）：先不叫人；它停下、报错或说自己卡住了才叫。 */
const leadHandling = ({ goal }: NeedRequirement) => Boolean(goal?.drive.enabled) && ['scheduled', 'working', 'waiting'].includes(goal!.drive.phase)

/** 开着持续推进，Lead 却停下了：没有人会再往下做，要让人知道（docs/design/49 §7）。 */
function leadStoppedNeed(requirement: NeedRequirement, members: SpaceMember[]): NeedItem | undefined {
  const drive = requirement.goal?.drive
  if (!drive?.enabled || (drive.phase !== 'idle' && drive.phase !== 'blocked')) return undefined
  return { key: `failure:lead:${requirement.id}`, kind: 'failure', level: drive.phase === 'blocked' ? 'high' : 'medium', title: requirement.title, detail: drive.reason ?? 'Lead 停下了，没有下一步',
    action: '看怎么继续', href: `/req/${e(requirement.id)}?tab=chat`, at: drive.lastActionAt ?? requirement.updatedAt,
    requirementId: requirement.id, requirementTitle: requirement.title, assignees: responsible(members, requirement.owner) }
}

function attentionNeed(item: AttentionItem, requirement: NeedRequirement, members: SpaceMember[]): NeedItem {
  const ACTION = { approve: '去审批', answer: '去回答', choice: '去选择' }
  return { key: `attention:${item.requestId}`, kind: 'attention', level: 'high', title: item.ask, action: ACTION[item.form], href: `/attention?requestId=${e(item.requestId)}`, at: item.createdAt, ref: item.requestId,
    requirementId: requirement.id, requirementTitle: requirement.title, runId: item.runId, nodeId: item.nodeId, assignees: attentionAssignees(item, members, requirement.owner).ids }
}

function failureNeed(requirement: NeedRequirement, stuck: NonNullable<RequirementOutcome['stuck']>, members: SpaceMember[]): NeedItem {
  const interrupted = requirement.outcome?.flow === 'interrupted'
  const where = stuck.title && (interrupted ? `停在「${stuck.title}」` : `卡在「${stuck.title}」`)
  return { key: `failure:${stuck.runId}`, kind: 'failure', level: 'high', title: requirement.title, detail: [where, stuck.reason].filter(Boolean).join('：') || '运行失败',
    action: interrupted ? '继续运行' : '看原因', href: runHref(stuck.runId, stuck.nodeId), at: requirement.updatedAt,
    requirementId: requirement.id, requirementTitle: requirement.title, runId: stuck.runId, ...(stuck.nodeId ? { nodeId: stuck.nodeId } : {}), assignees: responsible(members, requirement.owner) }
}

/** Lead 回合或它派的任务刚失败、主流程本身没卡住：一天内提醒，之后只留在需求对话里。 */
function taskFailureNeed(requirement: NeedRequirement, members: SpaceMember[], now: Date): NeedItem | undefined {
  const last = requirement.recentRuns?.at(-1)
  if (last?.kind !== 'task' || last.status !== 'failed' || now.getTime() - Date.parse(last.startedAt) >= DAY) return undefined
  return { key: `failure:${last.runId}`, kind: 'failure', level: 'medium', title: requirement.title, detail: 'Lead 最近一次处理失败', action: '看原因', href: `/req/${e(requirement.id)}?tab=chat`, at: last.startedAt,
    requirementId: requirement.id, requirementTitle: requirement.title, runId: last.runId, assignees: responsible(members, requirement.owner) }
}

function acceptanceNeed(requirement: NeedRequirement, { acceptance, release }: RequirementOutcome, members: SpaceMember[]): NeedItem {
  const criteria = acceptance.total ? `${acceptance.met}/${acceptance.total} 条验收标准有证据` : acceptanceLabel(acceptance)
  const blockers = release?.blockers?.length ? `（${release.blockers.length} 项阻塞）` : ''
  return { key: `acceptance:${requirement.id}`, kind: 'acceptance', level: release?.verdict === 'blocked' ? 'high' : 'medium', title: requirement.title,
    detail: ['流程已跑完', criteria, release && `准出结论：${releaseLabel(release)}${blockers}`, release?.verdict === 'pass' && basisWarning(release)].filter(Boolean).join(' · '),
    action: '去验收', href: `/req/${e(requirement.id)}?tab=acceptance`, at: release?.at ?? requirement.updatedAt, requirementId: requirement.id, requirementTitle: requirement.title,
    ...(requirement.primaryRunId ? { runId: requirement.primaryRunId } : {}), assignees: responsible(members, requirement.owner) }
}

function proposalNeed(proposal: Proposal, members: SpaceMember[]): NeedItem {
  return { key: `proposal:${proposal.id}`, kind: 'proposal', level: proposal.risk === 'high' ? 'high' : 'medium', title: proposal.title, detail: proposal.summary, action: '去批准',
    href: `/?thread=${e(proposal.threadId)}`, at: proposal.createdAt, ref: proposal.id, assignees: responsible(members) }
}

function riskNeed(risk: Risk, requirement: NeedRequirement | undefined, members: SpaceMember[]): NeedItem {
  return { key: `risk:${risk.key}`, kind: 'risk', level: risk.level, title: risk.title, detail: risk.detail, action: RISK_ACTION[risk.kind] ?? '去看看',
    href: inSpace(risk.evidence[0]?.href ?? '/'), at: risk.firstSeenAt, ref: risk.key,
    ...(requirement ? { requirementId: requirement.id, requirementTitle: requirement.title } : {}),
    ...(risk.runId ? { runId: risk.runId } : {}), ...(risk.nodeId ? { nodeId: risk.nodeId } : {}), assignees: responsible(members, requirement?.owner) }
}

export function needsOf({ requirements, attention, proposals = [], risks = [], members = [], now = new Date() }: NeedsInput): NeedItem[] {
  const visible = new Map<RequirementId, NeedRequirement>(requirements.filter(({ status }) => status !== 'archived').map((item) => [item.id, item]))
  const items: NeedItem[] = []
  for (const item of attention) {
    const requirement = visible.get(item.requirementId)
    if (requirement && !item.answeredAt) items.push(attentionNeed(item, requirement, members))
  }
  const asked = new Set(items.map((item) => item.requirementId))
  for (const requirement of visible.values()) {
    const { outcome, status } = requirement
    // 有待办就先答待办：答完流程自己会继续，不再叫人看同一处失败
    if (!outcome || asked.has(requirement.id) || status === 'delivered') continue
    const handling = leadHandling(requirement)
    if (outcome.stuck && !handling) {
      items.push(failureNeed(requirement, outcome.stuck, members))
      continue
    }
    const review = requirementPhase({ status, outcome }) === 'review'
    const failed = handling ? undefined : taskFailureNeed(requirement, members, now) ?? (review ? undefined : leadStoppedNeed(requirement, members))
    if (failed) items.push(failed)
    if (review) items.push(acceptanceNeed(requirement, outcome, members))
  }
  items.push(...proposals.filter(({ status }) => status === 'pending').map((proposal) => proposalNeed(proposal, members)))
  const covered = new Set(items.map((item) => item.runId).filter(Boolean))
  for (const risk of risks) {
    if (risk.state !== 'open' || risk.kind === 'waiting-human' || (EXPLAINS_STUCK.has(risk.kind) && covered.has(risk.runId))) continue
    const requirement = risk.requirementId ? visible.get(risk.requirementId) : undefined
    if (!risk.requirementId || requirement) items.push(riskNeed(risk, requirement, members))
  }
  return items.sort((a, b) => RANK[a.kind] - RANK[b.kind] || Number(b.level === 'high') - Number(a.level === 'high') || a.at.localeCompare(b.at) || a.key.localeCompare(b.key))
}
