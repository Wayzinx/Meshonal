import type { StewardMessage, StewardStreamEvent } from '@meshonal/core'

/**
 * 管家与设备会话的流式消息归并（纯函数，对齐 Web 端 thread-reducer 语义）。
 * 正确处理本地乐观消息与服务端 SSE / HTTP 返回乱序到达、流中途拉取详情不覆盖更长流式正文。
 */
export const isLocalMessage = (m: StewardMessage) => m.id.startsWith('local-')

function mergeBy<T>(prev: T[] | undefined, next: T[] | undefined, key: (x: T) => string): T[] | undefined {
  if (!prev?.length) return next
  if (!next?.length) return prev
  const out = prev.slice()
  for (const item of next) {
    const i = out.findIndex((existing) => key(existing) === key(item))
    if (i < 0) out.push(item)
    else out[i] = item
  }
  return out
}

export function upsertMessage(list: StewardMessage[], msg: StewardMessage): StewardMessage[] {
  const i = list.findIndex((x) => x.id === msg.id)
  if (i < 0) return [...list, msg]
  const prev = list[i]!
  if (msg.status === 'streaming' && prev.status && prev.status !== 'streaming') return list
  const next = list.slice()
  next[i] = {
    ...prev,
    ...msg,
    text: msg.status === 'streaming' && msg.text.length < prev.text.length ? prev.text : msg.text,
    tools: mergeBy(prev.tools, msg.tools, (t) => t.id),
    proposalIds: mergeBy(prev.proposalIds, msg.proposalIds, (id) => id),
    delegations: mergeBy(prev.delegations, msg.delegations, (d) => d.messageId),
    citations: msg.citations?.length ? msg.citations : prev.citations,
  }
  return next
}

function absorbLocal(list: StewardMessage[], msg: StewardMessage): StewardMessage[] {
  if (msg.role !== 'user' || list.some((x) => x.id === msg.id)) return upsertMessage(list, msg)
  const i = list.findIndex((x) => isLocalMessage(x) && x.text === msg.text && x.status !== 'error')
  if (i < 0) return upsertMessage(list, msg)
  const next = list.slice()
  next[i] = msg
  return next
}

export function settleLocalMessage(list: StewardMessage[], localId: string, msg: StewardMessage): StewardMessage[] {
  if (!list.some((x) => x.id === localId)) return upsertMessage(list, msg)
  if (list.some((x) => x.id === msg.id)) return upsertMessage(list.filter((x) => x.id !== localId), msg)
  return list.map((x) => (x.id === localId ? msg : x))
}

export function mergeThreadDetail(cur: StewardMessage[], fresh: StewardMessage[]): StewardMessage[] {
  const kept = cur.filter((m) => !isLocalMessage(m) || !fresh.some((x) => x.role === 'user' && x.text === m.text))
  return fresh.reduce(upsertMessage, kept)
}

export function applyStewardEvent(cur: StewardMessage[], event: StewardStreamEvent): StewardMessage[] {
  const patch = (id: string, fn: (m: StewardMessage) => StewardMessage) => cur.map((m) => (m.id === id ? fn(m) : m))
  switch (event.type) {
    case 'message':
      return absorbLocal(cur, event.message)
    case 'thinking':
      return patch(event.messageId, (m) => ({ ...m, thinking: event.text }))
    case 'tool':
      return patch(event.messageId, (m) => {
        const tools = m.tools ?? []
        const i = tools.findIndex((t) => t.id === event.tool.id)
        return { ...m, tools: i < 0 ? [...tools, event.tool] : tools.map((t, j) => (j === i ? event.tool : t)) }
      })
    case 'delta':
      return patch(event.messageId, (m) => m.status === 'streaming'
        ? { ...m, text: event.reset ? event.text : m.text + event.text }
        : m)
    case 'blocks':
      return patch(event.messageId, (m) => ({ ...m, blocks: event.blocks }))
    case 'proposal': {
      const live = [...cur].reverse().find((m) => m.status === 'streaming')
      if (!live || live.proposalIds?.includes(event.proposal.id)) return cur
      return patch(live.id, (m) => ({ ...m, proposalIds: [...(m.proposalIds ?? []), event.proposal.id] }))
    }
    case 'delegation':
      return patch(event.messageId, (m) => {
        const list = m.delegations ?? []
        const i = list.findIndex((d) => d.messageId === event.delegation.messageId)
        return { ...m, delegations: i < 0 ? [...list, event.delegation] : list.map((d, j) => (j === i ? event.delegation : d)) }
      })
    case 'done':
      return patch(event.messageId, (m) => (m.status === 'streaming' ? { ...m, status: 'done' } : m))
    case 'error':
      return patch(event.messageId, (m) => ({ ...m, status: 'error', error: event.error }))
    default:
      return cur
  }
}
