import type { ProjectOverview } from '@meshonal/core'
import { reqBusy } from '../../lib/status'

/** 首页标题下的一句现状：先说要人处理的（与待办页、侧栏同一份清单），再说在跑的。流水线数还没读到时不猜。 */
export function homeLine(p: Pick<ProjectOverview, 'needs' | 'requirements'>, workflows: number | undefined): string {
  const parts: string[] = []
  if (workflows === 0) parts.push('还没有流水线')
  if (!p.requirements.length) parts.push('还没有需求')
  if (p.needs?.length) parts.push(`${p.needs.length} 件事等人处理`)
  const running = p.requirements.filter(reqBusy).length
  if (running) parts.push(`${running} 个需求在跑`)
  return parts.join(' · ') || '没有等人处理的事'
}
