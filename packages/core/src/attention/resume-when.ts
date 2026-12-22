import { join } from 'node:path'
import type { AttentionItem, ProjectStores, ResumeCheck } from '../interfaces.js'
import type { NodeDef } from '../types.js'
import { answerOrRead, recordAnswerOnce } from '../engine/answers.js'
import { command } from '../engine/process.js'
import { withFileLock } from '../store/file-lock.js'
import { readJsonFile, toJsonText, writeFileAtomic } from '../store/fs-utils.js'
import { runDir } from '../store/paths.js'
import { runHead } from '../store/run-heads.js'
import { timeboxMs } from '../util/duration.js'

/** 自动作答的署名：决策文件和事件里都看得出不是人点的。 */
export const RESUME_WHEN_ACTOR = { type: 'system', id: 'resume-when' } as const
export const byResumeWhen = (item: AttentionItem) => item.answeredBy?.type === 'system' && item.answeredBy.id === RESUME_WHEN_ACTOR.id

const DEFAULT_EVERY = '5m'
const MIN_EVERY_MS = 60_000
const TIMEOUT_MS = 60_000
const PARALLEL = 4
/** Hub 每分钟看一次谁到点了；提前半分钟算到点，否则"每 5 分钟"实际会变成 6 分钟。 */
const EARLY_MS = 30_000

type Checks = Record<string, ResumeCheck>
const checksFile = (stores: ProjectStores) => join(stores.meshonalDir, 'attention-checks.json')
export const resumeChecks = async (stores: ProjectStores): Promise<Checks> => (await readJsonFile<Checks>(checksFile(stores))) ?? {}

export function validateResumeWhen(node: Extract<NodeDef, { kind: 'human' }>): void {
  const when = node.resumeWhen
  if (!when) return
  if (node.form === 'approve') throw new Error(`${node.id}：审批不能配 resumeWhen，脚本不能代人签字；要等外部事件请用 choice 或 answer`)
  if (!when.run.trim()) throw new Error(`${node.id}：resumeWhen.run 不能为空`)
  if (node.form === 'choice' ? !node.choices?.includes(when.answer) : !when.answer.trim()) {
    throw new Error(`${node.id}：resumeWhen.answer 必须是${node.form === 'choice' ? '其中一个选项' : '非空文本'}`)
  }
  if (timeboxMs(when.every ?? DEFAULT_EVERY)! < MIN_EVERY_MS) throw new Error(`${node.id}：resumeWhen.every 最短 1m`)
}

function due(item: AttentionItem, last: ResumeCheck | undefined, now: number): boolean {
  if (!item.resumeWhen) return false
  return !last || now - Date.parse(last.at) >= timeboxMs(item.resumeWhen.every ?? DEFAULT_EVERY)! - EARLY_MS
}

const lastLine = (output: string) => output.replace(/\u001b\[[\d;]*m/g, '').split('\n').map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 200)

async function check(stores: ProjectStores, item: AttentionItem, signal?: AbortSignal): Promise<{ met: boolean; result: Omit<ResumeCheck, 'at'> }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const { code, output } = await command(item.resumeWhen!.run, stores.projectDir, {
    MESHONAL_RUN_ID: item.runId, MESHONAL_REQ: item.requirementId, MESHONAL_WORKSPACE: stores.workspaces.dir(item.requirementId), MESHONAL_NODE: item.nodeId,
  }, signal ? AbortSignal.any([signal, timeout]) : timeout).catch((error) => { throw timeout.aborted ? new Error('检查超过 60 秒，已中止') : error })
  const message = lastLine(output)
  // 0 满足，1 还没满足；其他（命令不存在、脚本抛错）说明没查成，不能当作"还没满足"
  if (code === 0 || code === 1) return { met: code === 0, result: { message } }
  return { met: false, result: { error: true, message: message ?? `命令以退出码 ${code} 结束` } }
}

/** 作答之后、续跑之前进程退出过：运行还停在这个节点上，待办列表里又没有它了，要再续跑一次。 */
async function unresumed(stores: ProjectStores, items: AttentionItem[]): Promise<AttentionItem[]> {
  // 循环里同一节点会反复提问，只看最后一次
  const latest = new Map(items.filter((item) => item.resumeWhen).map((item) => [`${item.runId}:${item.nodeId}`, item]))
  const stuck = await Promise.all([...latest.values()].filter(byResumeWhen).map(async (item) => {
    // 大多数运行早就往下走了，先看有缓存的概要
    if ((await runHead(runDir(stores.meshonalDir, item.runId)))?.status !== 'waiting_human') return []
    return (await stores.runs.get(item.runId))?.nodes[item.nodeId]?.status === 'waiting_human' ? [item] : []
  }))
  return stuck.flat()
}

// 命令可能跑得比检查间隔久，同一待办同时只查一次
const checking = new Set<string>()

/**
 * 等外部事件（docs/design/50 §6）：到点的待办各跑一次命令，满足就作答。返回这次作答的、和上次作答后没续上的待办，由调用方续跑。
 * 只看还在等这个节点的运行；人先答了以人的为准。
 */
export async function checkResumeConditions(stores: ProjectStores, options: { now?: Date; signal?: AbortSignal } = {}): Promise<AttentionItem[]> {
  const now = options.now ?? new Date()
  const last = await resumeChecks(stores)
  const key = (item: AttentionItem) => `${stores.meshonalDir}:${item.requestId}`
  const items = await stores.attention.list()
  const answered = await unresumed(stores, items), results: Checks = {}
  const queue = items.filter((item) => !item.answeredAt && due(item, last[item.requestId], now.getTime()) && !checking.has(key(item)))
  if (!queue.length) return answered
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      if (checking.has(key(item))) continue
      checking.add(key(item))
      try {
        const run = await stores.runs.get(item.runId)
        if (run?.nodes[item.nodeId]?.status !== 'waiting_human' || !['running', 'waiting_human'].includes(run.status)) continue
        const { met, result } = await check(stores, item, options.signal)
        results[item.requestId] = { at: now.toISOString(), ...result }
        if (!met) continue
        const { answer } = item.resumeWhen!
        const { message } = result
        // 选项原文要留给流程条件精确比较，检查输出放备注；文本回答没有备注，直接接在后面
        const input = item.form === 'choice' ? { decision: 'choice', answer, ...(message ? { note: message } : {}) } : { answer: message ? `${answer}：${message}` : answer }
        const settled = await answerOrRead(stores, item, { ...input, by: RESUME_WHEN_ACTOR })
        await recordAnswerOnce(stores, item.runId, settled)
        if (byResumeWhen(settled)) answered.push(settled)
      } catch (error) {
        if (options.signal?.aborted) throw error
        // 一个待办出错不能让同一批的其他待办白查
        results[item.requestId] = { at: now.toISOString(), error: true, message: error instanceof Error ? error.message : String(error) }
      } finally { checking.delete(key(item)) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker))
  await withFileLock(checksFile(stores), async () => {
    const pending = new Set((await stores.attention.list({ pending: true })).map((item) => item.requestId))
    const next = Object.entries({ ...await resumeChecks(stores), ...results }).filter(([requestId]) => pending.has(requestId))
    await writeFileAtomic(checksFile(stores), toJsonText(Object.fromEntries(next)))
  })
  return answered
}
