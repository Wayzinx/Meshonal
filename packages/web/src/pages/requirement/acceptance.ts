import type { ArtifactListItem, GoalCriterion, RequirementGoalView } from '@meshonal/core'
import { hasExplicitCriteria } from '@meshonal/core/outcome'

export interface CriterionRow extends Pick<GoalCriterion, 'id' | 'text' | 'required' | 'status' | 'evidence' | 'note'> {
  /** 登记过的证据现在失效的原因。 */
  issue?: string
}

/** 要展示的验收标准：目标还没建立时用描述里解析出来的草稿（id 和建立后一致，可以直接登记证据）。 */
export function criterionRows(goal: RequirementGoalView): CriterionRow[] {
  if (goal.legacy) return (goal.draft ?? []).map((item) => ({ ...item, status: 'pending', evidence: [] }))
  if (!hasExplicitCriteria(goal)) return []
  return goal.criteria.map((item) => {
    const own = `${item.id} 的`
    const issue = goal.evidenceIssues.find((text) => text.startsWith(own))?.slice(own.length).trim()
    return { ...item, ...(issue ? { issue } : {}) }
  })
}

export const proven = (row: CriterionRow) => row.status === 'met' && row.evidence.length > 0
/** 接受交付前还缺证据的必选项。 */
export const missingRows = (rows: CriterionRow[]) => rows.filter((row) => row.required && !proven(row))

const fileName = (path: string) => path.split('/').pop() ?? path
const PROOF_KINDS = new Set<ArtifactListItem['kind']>(['report', 'verdict', 'evidence', 'review'])

/** 登记证据时的产物顺序：验收标准里点名的在前，其次最终版，再是报告和证据类，其余按路径。撤回的产物不能当证据。 */
export function evidenceOptions(text: string, artifacts: ArtifactListItem[]): ArtifactListItem[] {
  const rank = (item: ArtifactListItem) => (named(text, item) ? 0 : item.final ? 1 : PROOF_KINDS.has(item.kind) ? 2 : 3)
  return artifacts.filter((item) => item.versions.at(-1)?.sha256).sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))
}

/** 标准里直接写了文件名的产物，可以一键登记。 */
export const namedEvidence = (text: string, artifacts: ArtifactListItem[]) => evidenceOptions(text, artifacts).filter((item) => named(text, item))
const named = (text: string, item: ArtifactListItem) => text.includes(fileName(item.path))
/** 默认登记哪一版：定了最终版就用最终版，否则最新一版。 */
export const evidenceVersion = (item: ArtifactListItem) => item.final?.version ?? item.versions.at(-1)!.version

/** 现在还不能接受交付的原因；undefined 表示可以点。 */
export function acceptBlocker({ missing, waived, note, releaseBlocked }: { missing: CriterionRow[]; waived: string[]; note: string; releaseBlocked: boolean }): string | undefined {
  const open = missing.filter((row) => !waived.includes(row.id))
  if (open.length) return `${open.map((row) => row.id).join('、')} 还没有证据`
  if (note.trim()) return undefined
  if (waived.length) return '由你担保的项要写明原因'
  return releaseBlocked ? '准出结论是不准出，要写明为什么仍然接受' : undefined
}
