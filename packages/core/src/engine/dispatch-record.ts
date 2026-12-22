import { open, readdir } from 'node:fs/promises'
import type { EventEnvelope, EventPayloads, InvocationStart } from '../types.js'
import { eventsFile, runsDir } from '../store/paths.js'
import { spaceCache } from '../store/space-cache.js'
import { harnessEnvFailure, worthBlaming } from './harness-failure.js'

const KEEP = 20
const HISTORY_RUNS = 60

/** 一个角色最近交给某个执行器的结果，给派活打分用（docs/design/49 §5）。 */
export interface DispatchRecord {
  role: string
  harness: string
  model?: string
  recent: Array<{ at: string; ok: boolean }>
}
type Target = Pick<DispatchRecord, 'role' | 'harness' | 'model'>

const keyOf = ({ role, harness, model }: Target): string => `${role}|${harness}|${model ?? ''}`
const tally = (recent: DispatchRecord['recent']) => ({ ok: recent.filter(item => item.ok).length, total: recent.length })
const add = (all: Map<string, DispatchRecord>, target: Target, at: string, ok: boolean) =>
  all.set(keyOf(target), { ...target, recent: [...all.get(keyOf(target))?.recent ?? [], { at, ok }].slice(-KEEP) })

const HISTORY_LINE = /"type":"(?:invocation\.started|invocation\.finished|node\.failed)"/
const UNFINISHED = /^(?:完成标准未满足|缺少必需产物|结构化结果不符合要求)/

/** 一次运行里每个节点每次尝试的结果。只认 agent 自己成没成：环境问题、平台报错和人为取消都不算它的。 */
async function runResults(meshonalDir: string, runId: string): Promise<Array<{ target: Target; at: string; ok: boolean }>> {
  const calls = new Map<string, InvocationStart>()
  const results = new Map<string, { target: Target; at: string; ok: boolean }>()
  const lastOf = new Map<string, string>()
  for await (const line of (await open(eventsFile(meshonalDir, runId))).readLines()) {
    if (!HISTORY_LINE.test(line)) continue
    const event = JSON.parse(line) as EventEnvelope
    if (event.type === 'invocation.started') {
      const call = event.data as InvocationStart
      calls.set(call.id, call)
    } else if (event.type === 'node.failed') {
      const last = results.get(lastOf.get(event.nodeId ?? '') ?? '')
      if (last && UNFINISHED.test((event.data as EventPayloads['node.failed']).error)) last.ok = false
    } else {
      const { id, outcome, error = '' } = event.data as EventPayloads['invocation.finished']
      const call = calls.get(id)
      if (!call?.agentRole || outcome === 'cancelled') continue
      const kind = harnessEnvFailure(error)
      if (outcome === 'error' && !(kind && worthBlaming(kind))) continue
      const target = { role: call.agentRole, harness: call.harness, ...(call.model.requested ? { model: call.model.requested } : {}) }
      // 同一次尝试里的追问、补交只算一次，以最后的结果为准
      const key = [call.nodeId, call.attempt, call.checkpointId, keyOf(target)].join('|')
      results.set(key, { target, at: event.ts, ok: outcome === 'ok' })
      lastOf.set(call.nodeId, key)
    }
  }
  return [...results.values()]
}

/** 老空间还没有成绩：从最近的运行里补出来，不用从零攒。 */
async function fromHistory(meshonalDir: string): Promise<Map<string, DispatchRecord>> {
  const entries = await readdir(runsDir(meshonalDir), { withFileTypes: true }).catch(() => [])
  const runs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort().slice(-HISTORY_RUNS)
  const all = new Map<string, DispatchRecord>()
  const results = (await Promise.all(runs.map(id => runResults(meshonalDir, id).catch(() => [])))).flat()
  for (const { target, at, ok } of results.sort((a, b) => a.at.localeCompare(b.at))) add(all, target, at, ok)
  return all
}

const records = spaceCache<DispatchRecord>('dispatch-history.json', fromHistory)

export async function recordDispatch(meshonalDir: string, target: Target, ok: boolean): Promise<void> {
  add(await records.read(meshonalDir), target, new Date().toISOString(), ok)
  await records.save(meshonalDir)
}

export async function dispatchTally(meshonalDir: string, target: Target): Promise<{ ok: number; total: number }> {
  return tally((await records.read(meshonalDir)).get(keyOf(target))?.recent ?? [])
}

export async function listDispatchTallies(meshonalDir: string): Promise<Array<Target & { ok: number; total: number }>> {
  return [...(await records.read(meshonalDir)).values()].map(({ recent, ...target }) => ({ ...target, ...tally(recent) }))
}
