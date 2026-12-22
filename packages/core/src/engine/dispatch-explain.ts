import type { DispatchCandidate, DispatchDecision, DispatchWait } from '../types.js'

type Factor = NonNullable<DispatchCandidate['factors']>[number]
export type HarnessLabel = (harness: string, model?: string) => string

const plainLabel: HarnessLabel = (harness, model) => model ? `${harness} · ${model}` : harness
const pointsOf = (candidate: DispatchCandidate, name: Factor['name']): number => candidate.factors?.find(factor => factor.name === name)?.points ?? 0

/** 主选能用却没用它：找出差得最多的那一项，说清是输在哪。 */
function whyBehind(primary: DispatchCandidate, chosen: DispatchCandidate): string | undefined {
  const gaps = (chosen.factors ?? []).filter(factor => factor.name !== 'order')
    .map(factor => ({ factor, gap: factor.points - pointsOf(primary, factor.name) }))
    .sort((a, b) => b.gap - a.gap)
  const { factor, gap } = gaps[0] ?? { gap: 0 }
  if (!factor || gap <= 0) return undefined
  return factor.name === 'session' ? factor.detail : primary.factors?.find(item => item.name === factor.name)?.detail
}

/** 画布、需求卡上的短说法。 */
export const waitWord = ({ kind }: Pick<DispatchWait, 'kind'>): string => kind === 'slot' ? '在排队' : '等恢复'

/** 为什么派给它，一句话；label 把执行器 id 换成界面上的名字。 */
export function explainDecision({ position, candidates }: Pick<DispatchDecision, 'position' | 'candidates'>, label: HarnessLabel = plainLabel): string {
  const chosen = candidates.find(item => item.position === position)
  if (!chosen) return ''
  const primary = candidates.find(item => item.position === 0)
  const nameOf = (candidate: DispatchCandidate) => label(candidate.harness, candidate.model)
  if (position > 0 && primary) {
    const why = primary.excluded ?? whyBehind(primary, chosen)
    return why ? `没用主选 ${nameOf(primary)}：${why}` : `没用主选 ${nameOf(primary)}`
  }
  const details = ['session', 'record', 'quota'].flatMap(name => chosen.factors?.find(factor => factor.name === name)?.detail ?? [])
  return ['主选', ...details.filter(detail => !/未知$|还没用过/.test(detail))].join('，')
}
