import { stewardId, StewardError, type StewardAgent, type StewardSpace, type StewardStore } from '@meshonal/core'
import { HttpError, safeId, text } from './http.js'

type Destination = { to: string; space?: never; requirement?: never } | { to?: never; space: string; requirement: string }
type HandoffLink = Destination & { from: string; message: string; createdAt: string }

// 全部关系只存于本人的 StewardStore，不向需求、团队或目标设备写入私人会话 ID。
const FILE = 'handoffs.json'
const records = async (store: StewardStore) => await store.read<HandoffLink[]>(FILE) ?? []
const touches = (item: HandoffLink, id: string) => item.from === id || item.to === id

function destination(from: string, input: Record<string, unknown>): Destination {
  if (Object.keys(input).some(key => !['message', 'to', 'space', 'requirement'].includes(key)))
    throw new HttpError(400, '交接记录只接受消息和目标标识')
  if (input.to !== undefined) {
    if (input.space !== undefined || input.requirement !== undefined) throw new HttpError(400, '只能选择一个交接目标')
    const to = stewardId(text(input.to, '目标会话'))
    if (to === from) throw new HttpError(400, '请选择其他会话')
    return { to }
  }
  return { space: stewardId(text(input.space, '目标空间')), requirement: safeId(stewardId(text(input.requirement, '目标需求'))) }
}

async function checkDestination(agent: StewardAgent, target: Destination) {
  if (target.to !== undefined) {
    await agent.store.thread(target.to)
    return
  }
  const { stores } = await agent.deps.open(target.space)
  const req = await stores.workspaces.getRequirement(target.requirement)
  if (!req) throw new HttpError(404, '目标需求不存在')
  return req.createdAt
}

export async function addHandoff(agent: StewardAgent, from: string, input: Record<string, unknown>) {
  const message = stewardId(text(input.message, '来源消息'))
  const target = destination(from, input)
  const { store } = agent
  return store.serial(async () => {
    const source = (await store.messages(from)).find(m => m.id === message && m.threadId === from)
    if (!source || source.role !== 'steward' || source.kind === 'handover') throw new HttpError(404, '找不到来源回复')
    if (source.status === 'streaming') throw new HttpError(409, '请等这条回复结束后再交接')
    if (!target.to && source.status && source.status !== 'done') throw new HttpError(409, '中断或失败的回复只能用于继续会话')
    const created = await checkDestination(agent, target)
    const all = await records(store)
    const same = (row: HandoffLink) => row.from === from && row.message === message && row.to === target.to &&
      row.space === target.space && row.requirement === target.requirement
    const existing = all.find(same)
    if (existing && (!created || created <= existing.createdAt)) return existing
    const item = { from, message, ...target, createdAt: new Date().toISOString() }
    await store.write(FILE, [item, ...all.filter(row => !same(row))])
    return item
  })
}

export async function listHandoffs(agent: StewardAgent, id: string) {
  const { store } = agent
  await store.thread(id)
  const related = (await records(store)).filter(item => touches(item, id))
  // 只在本次读取中复用授权结果，成员变更或移除空间后不再显示目标。
  const spaces = new Map<string, Promise<StewardSpace>>()
  const visible = await Promise.all(related.map(async item => {
    try {
      if (item.to !== undefined) {
        await store.thread(item.to === id ? item.from : item.to)
        return true
      }
      const space = spaces.get(item.space) ?? agent.deps.open(item.space)
      spaces.set(item.space, space)
      const req = await (await space).stores.workspaces.getRequirement(item.requirement)
      // 已删除的需求编号可能被重新使用。
      return !!req && req.createdAt <= item.createdAt
    } catch (error) {
      if (error instanceof StewardError && (error.status === 403 || error.status === 404)) return false
      throw error
    }
  }))
  return related.filter((_, index) => visible[index])
}

export async function deleteThreadAndHandoffs(store: StewardStore, id: string) {
  await store.serial(async () => {
    const all = await records(store)
    await store.deleteThread(id)
    const keep = all.filter(item => !touches(item, id))
    if (keep.length !== all.length) await store.write(FILE, keep)
  })
}
