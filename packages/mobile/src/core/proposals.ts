import type { Proposal } from '@meshonal/core'

/**
 * 与 Web 控制台 proposal-step.tsx 的 confirmTargetOf 保持一致：
 * 高风险与删除类提案批准前要手动输入目标确认，服务端对删除类会校验 confirm。
 */
const DESTRUCTIVE = /(^|\.)(delete|remove|purge|cancel|archive)$/

export function confirmTargetOf(p: Pick<Proposal, 'risk' | 'steps'>): string | undefined {
  const risky = p.steps.find((s) => s.kind === 'command' && DESTRUCTIVE.test(s.commandId))
  if (p.risk !== 'high' && !risky) return undefined
  const s = risky ?? p.steps[0]
  if (!s) return undefined
  if (s.kind === 'workflow') return s.workflowId
  if (s.kind === 'file') return s.path
  const v = ['id', 'runId', 'requirementId', 'baseId', 'spaceId', 'name'].map((k) => s.input[k]).find((x) => typeof x === 'string' && x)
  return (v as string | undefined) ?? s.commandId
}
