import type { ReleaseBasis, ReleaseDecision, RequirementFlow, RequirementOutcome } from '../api.js'
import type { RequirementGoal } from '../goals/types.js'
import type { EvidenceOrigin, RequirementStatus } from '../types.js'

/**
 * 需求状态的唯一口径（docs/design/48 §1）：网页、管家、命令行都从这里取词，不各自拼。
 * 本文件只有纯函数、没有 Node 依赖，前端经 `@meshonal/core/outcome` 直接引用。
 */
export type RequirementPhase = 'draft' | 'running' | 'waiting' | 'interrupted' | 'blocked' | 'review' | 'delivered' | 'archived'

export const PHASE_LABEL: Record<RequirementPhase, string> = {
  draft: '未开始', running: '进行中', waiting: '等人处理', interrupted: '已中断',
  blocked: '阻塞', review: '待验收', delivered: '已交付', archived: '已归档',
}

export interface PhaseInput {
  status: RequirementStatus
  outcome?: RequirementOutcome
  pendingAttention?: number
}

/** 先看人已经下过的结论（归档、交付），再看有没有事等人，最后才看流程走到哪。 */
export function requirementPhase({ status, outcome, pendingAttention }: PhaseInput): RequirementPhase {
  if (status === 'archived' || status === 'delivered') return status
  if (pendingAttention) return 'waiting'
  const flow = outcome?.flow
  if (status === 'blocked' || flow === 'blocked') return 'blocked'
  if (flow === 'interrupted' || flow === 'waiting' || flow === 'running') return flow
  if (flow === 'finished') return 'review'
  return status === 'draft' || flow === 'none' ? 'draft' : 'running'
}

export type RequirementGroup = 'draft' | 'active' | 'blocked' | 'review' | 'delivered' | 'archived'

/** 列表筛选和总数用的分组：不看待办，一个需求只落在一组里，各组加起来等于全部。 */
export function requirementGroup({ status, outcome }: PhaseInput): RequirementGroup {
  const phase = requirementPhase({ status, outcome })
  return phase === 'running' || phase === 'waiting' || phase === 'interrupted' ? 'active' : phase
}

/** 需求没写验收标准时，建立目标会自动补一条「完成目标：…」占位。 */
export const PLACEHOLDER_CRITERION = '完成目标：'

/** 目标里写了真正的验收标准；自动补的占位项不算。 */
export function hasExplicitCriteria({ criteria }: Pick<RequirementGoal, 'criteria'>): boolean {
  const [only, ...rest] = criteria
  return rest.length > 0 || (only !== undefined && !only.text.startsWith(PLACEHOLDER_CRITERION))
}

export const FLOW_LABEL: Record<RequirementFlow, string> = {
  none: '未开始', running: '进行中', waiting: '等人处理', interrupted: '已中断', blocked: '阻塞', finished: '已跑完',
}

export function acceptanceLabel({ status, met, total, waived }: RequirementOutcome['acceptance']): string {
  if (status === 'accepted') return waived ? `已验收（${waived} 项由人担保）` : '已验收'
  if (status === 'none') return '没写验收标准'
  return status === 'ready' ? `${met}/${total}，等你验收` : `${met}/${total}`
}

export const releaseLabel = (release: ReleaseDecision | undefined): string => release?.label ?? '还没有结论'

const unique = (names: Array<string | undefined>): string => [...new Set(names.filter(Boolean))].join('、')

/** 一份用例结果的来历：谁给的、测的哪个提交（docs/design/50 §1）。 */
export function originLabel({ by, who, tested, claimedCommit }: EvidenceOrigin): string {
  const source = by === 'platform' ? '平台执行' : by === 'human' ? `${who} 填写` : by === 'agent' ? `${who} 自己填写` : '来源不明'
  const commit = tested ? `，测的是 ${tested.head.slice(0, 7)}` : claimedCommit ? `，自报提交 ${claimedCommit.slice(0, 7)}` : ''
  return source + commit
}

/** 准出结论站在什么上面，一句话说清（docs/design/50 §3）。 */
export function basisLabel({ level, evidence }: ReleaseBasis): string {
  const by = (kind: EvidenceOrigin['by']) => evidence.filter((item) => item.by === kind)
  const commits = unique(evidence.map(({ tested }) => tested?.head.slice(0, 7))), claimed = unique(evidence.map(({ claimedCommit }) => claimedCommit?.slice(0, 7)))
  const suffix = commits ? `，测的是 ${commits}` : claimed ? `，自报提交 ${claimed}` : ''
  if (level === 'none') return '没有引用任何用例结果'
  if (level === 'platform') return `用例结果${by('human').length ? '由平台执行或由人填写' : '由平台执行'}${suffix}`
  const agents = unique(by('agent').map(({ who }) => who))
  if (level === 'self') return `用例结果和准出结论都是 ${agents} 给的，平台没有执行过${suffix}`
  return agents ? `用例结果由 ${agents} 填写，平台没有执行过${suffix}` : `有的用例结果来源不明${suffix}`
}

/** 准出结论的依据站不住的地方；站得住时返回 undefined。结论原样保留，只是界面不能给绿色。 */
export function basisWarning(release: ReleaseDecision | undefined): string | undefined {
  const basis = release?.basis
  if (basis?.stale) return `${basis.stale}，没有重跑`
  if (basis?.level === 'self') return '跑用例和给结论的是同一个角色'
  return basis?.level === 'none' ? '没有引用任何用例结果' : undefined
}

/**
 * 准出判定原文归一。只认「准出」这套说法：研发测试循环的判决也叫 verdict，里面的 pass / fail 不是准出结论。
 * 约定文件名 release-decision.json 本身就说明了用途，那里才接受英文写法（english = true）。
 */
export function releaseVerdict(text: string, english = false): ReleaseDecision['verdict'] | undefined {
  const value = text.trim().toLowerCase()
  if (/不[^，。；\s]{0,3}准出|未准出|禁止准出/.test(value)) return 'blocked'
  if (/条件[^，。；\s]{0,3}准出/.test(value)) return 'conditional'
  if (value.includes('准出')) return 'pass'
  if (!english) return undefined
  if (/^(?:conditional|conditionally[-_ ]approved|go[-_ ]with[-_ ]conditions)$/.test(value)) return 'conditional'
  if (/^(?:block(?:ed)?|reject(?:ed)?|fail(?:ed)?|no[-_ ]?go|not[-_ ]ready)$/.test(value)) return 'blocked'
  return /^(?:pass(?:ed)?|approved?|go|ready)$/.test(value) ? 'pass' : undefined
}
