import type { HarnessSelector } from '../types.js'
import type { HarnessHost } from './harness.js'
import type { DispatchFacts } from './dispatch-rank.js'
import { dispatchTally, recordDispatch } from './dispatch-record.js'
import { checkHarnessCircuit, recordHarnessFailure, recordHarnessSuccess, type HarnessCircuitTarget } from './harness-circuit.js'
import { circuitPolicyForKind, harnessEnvFailure, worthBlaming } from './harness-failure.js'
import { checkHarnessQuota, quotaResetAt } from './quota-guard.js'
import { formatResetAt, parseRetryAt } from './retry-at.js'
import { isRemoteTarget, type resolveHarnessSelector } from './selection.js'

/** 候选全在等额度恢复时最多等多久（分钟）。 */
export const DEFAULT_RESET_WAIT_MINUTES = 360

/** 这次调用里还没试过的一个候选。 */
export interface DispatchOption {
  selector: HarnessSelector
  position: number
  target: HarnessCircuitTarget
  /** 熔断中：还有健康候选时先不碰。 */
  cooling: boolean
  facts: DispatchFacts
}

const harnessIdOf = ({ harness, target }: HarnessSelector): string => isRemoteTarget(target) ? `remote:${harness}` : harness
/** 远端和本机的同名执行器分开计健康：设备掉线不能让本机的也进冷却。 */
const circuitTargetOf = ({ harness, provider, model, target }: HarnessSelector): HarnessCircuitTarget =>
  ({ harness: isRemoteTarget(target) ? `remote:${harness}${target?.nodeId ? `@${target.nodeId}` : ''}` : harness, provider, model })

/** 登录、配置、起不来这类熔断，冷却期内再试也没用；断线、超时、进程退出可能已经好了，没别的可用时值得再试一次。 */
export const worthLastTry = (kind: string | undefined): boolean => !!kind && circuitPolicyForKind(kind).threshold > 1

export function coolingNote(circuit: Awaited<ReturnType<typeof checkHarnessCircuit>>): string {
  const kind = circuit.entry?.lastKind ?? '环境不可用'
  if (circuit.resetAt !== undefined) return `${kind}，预计 ${formatResetAt(circuit.resetAt)}`
  return `${kind}，剩余约 ${Math.max(1, Math.ceil(circuit.remainingMs / 60_000))} 分钟`
}

/** 看一眼每个候选此刻的情况，给排名次用；真正调用前还会再核对一遍熔断和可用性。 */
export async function surveyOptions(chain: HarnessSelector[], options: {
  meshonalDir: string
  role: string
  /** 要接着干的会话在哪个执行器上。 */
  session?: string
  quotaFloorPct?: number
  resolve(selector: HarnessSelector): ReturnType<typeof resolveHarnessSelector>
}): Promise<DispatchOption[]> {
  return Promise.all(chain.map(async (selector, position) => {
    const target = circuitTargetOf(selector)
    const harness = harnessIdOf(selector)
    const circuit = await checkHarnessCircuit(options.meshonalDir, target)
    let resolved: ReturnType<typeof resolveHarnessSelector> | undefined
    let excluded = circuit.open ? `冷却中（${coolingNote(circuit)}）` : undefined
    try { resolved = options.resolve(selector) } catch (error) { excluded ??= error instanceof Error ? error.message : String(error) }
    // 只有用自己登录的订阅才有额度快照；接了别家 API 的按厂商报错处理
    const floor = options.quotaFloorPct ?? 0
    const quota = resolved?.pairing?.mode === 'builtin' ? await checkHarnessQuota(options.meshonalDir, harness, floor) : undefined
    const resetAt = quota?.low ? await quotaResetAt(options.meshonalDir, harness) : undefined
    if (resetAt !== undefined) excluded ??= `额度已用完，预计 ${formatResetAt(resetAt)}`
    else if (quota?.low && floor > 0) excluded ??= `剩余额度 ${Math.round(quota.remainingPct!)}%，低于下限 ${floor}%`
    const facts: DispatchFacts = {
      harness, model: selector.model, provider: selector.provider, position, excluded,
      session: options.session === harness && resolved?.harness.capabilities?.resume === true,
      record: await dispatchTally(options.meshonalDir, { role: options.role, harness, model: selector.model }),
      quotaPct: quota?.remainingPct,
    }
    return { selector, position, target, cooling: circuit.open, facts }
  }))
}

/**
 * 对话（总管、节点续聊）的结果也记下来：登录过期、额度用完，下一次派活就会避开。
 * 只有 role 有值时才计入同角色成绩：续聊能不能回上话，不代表这个角色的活干得好不好。
 */
export async function recordConversation(meshonalDir: string, { selector, role, ms, error }: { selector: HarnessSelector; role?: string; ms: number; error?: string }): Promise<void> {
  const target = circuitTargetOf(selector)
  const kind = error === undefined ? undefined : harnessEnvFailure(error)
  if (error === undefined) await recordHarnessSuccess(meshonalDir, target, ms)
  else if (kind) await recordHarnessFailure(meshonalDir, target, kind, error, undefined, parseRetryAt(error))
  if (role && (!kind || worthBlaming(kind))) await recordDispatch(meshonalDir, { role, harness: harnessIdOf(selector), model: selector.model }, error === undefined)
}

/** 有多少后续步骤在等它：直接或间接依赖它的节点；在循环、展开组里时连容器后面的一起算。 */
export function blockedSteps(graph: HarnessHost['graph'], id: string): number {
  const entries = [...graph?.entries?.() ?? []]
  const seen = new Set([id])
  const containers = new Set<string>()
  const queue = [id]
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    const parent = graph?.get(current)?.parent
    if (parent) containers.add(parent)
    const next = entries.flatMap(([other, { def }]) => (def.needs ?? []).includes(current!) ? [other] : [])
    for (const other of [...next, ...(parent ? [parent] : [])]) if (!seen.has(other)) { seen.add(other); queue.push(other) }
  }
  return seen.size - 1 - containers.size
}
