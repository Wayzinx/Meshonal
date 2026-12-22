import { join } from 'node:path'
import type { NeedItem, Proposal } from '../api.js'
import { needsOf, type NeedsInput } from '../insights/needs.js'
import type { ProjectStores } from '../interfaces.js'
import type { ExtraRisks } from './contracts.js'
import { openRisks } from './risks.js'
import { StewardStore } from './store.js'

/** 读齐四个来源再合成「需要我处理」：需求和待办由调用方给（读模型已经有了），提案和风险归空间总管管。 */
export async function spaceNeeds(space: { id: string; stores: ProjectStores }, known: Pick<NeedsInput, 'requirements' | 'attention'>, now = new Date(), extra?: ExtraRisks): Promise<NeedItem[]> {
  const steward = new StewardStore(join(space.stores.meshonalDir, 'space-steward'))
  const [proposals, risks] = await Promise.all([steward.list<Proposal>('proposals'), openRisks(steward, space, now, extra)])
  return needsOf({ ...known, proposals, risks, members: space.stores.config.members, now })
}
