import type { ReleaseDecision, RequirementFlow, RequirementOutcome } from '../api.js'
import type { RequirementGoal } from '../goals/types.js'
import type { RequirementStatus } from '../types.js'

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
