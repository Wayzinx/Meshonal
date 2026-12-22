import { BadgeCheck, FilePenLine, OctagonAlert, TriangleAlert, UserRoundCheck, type LucideIcon } from 'lucide-react'
import type { NeedKind } from '@meshonal/core'
import type { Tone } from '../lib/status'

/** 待办清单的五类事：首页、待办页、需求看板共用同一套名字和颜色。 */
export const NEED_KIND: Record<NeedKind, { label: string; icon: LucideIcon; tone: Tone }> = {
  attention: { label: '等人回答', icon: UserRoundCheck, tone: 'waiting' },
  failure: { label: '跑不下去', icon: OctagonAlert, tone: 'failed' },
  proposal: { label: '总管提案', icon: FilePenLine, tone: 'waiting' },
  acceptance: { label: '等验收', icon: BadgeCheck, tone: 'waiting' },
  risk: { label: '风险', icon: TriangleAlert, tone: 'waiting' },
}
