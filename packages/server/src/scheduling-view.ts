import { dispatchQueue, listDispatchTallies, listHarnessHealth, type DispatchEntry, type ProjectStores, type SchedulingEntry, type SchedulingView } from '@meshonal/core'

const entryOf = ({ title, role, runId, nodeId, since }: DispatchEntry & { since: number }): SchedulingEntry =>
  ({ title, since: new Date(since).toISOString(), ...(role ? { role } : {}), ...(runId ? { runId } : {}), ...(nodeId ? { nodeId } : {}) })

/** 调度此刻的样子（docs/design/49 §6）：名额来自进程内的队列，健康和成绩来自空间缓存。 */
export async function schedulingView(stores: ProjectStores): Promise<SchedulingView> {
  const queue = dispatchQueue(stores.meshonalDir)
  queue.configure(stores.config.scheduling?.limits)
  const { space, active, waiting, harnesses } = queue.view()
  const [health, tallies] = await Promise.all([listHarnessHealth(stores.meshonalDir), listDispatchTallies(stores.meshonalDir)])
  const rows = new Map(harnesses.map((item): [string, SchedulingView['harnesses'][number]] => [item.harness, item]))
  for (const { harness, state, openUntil, model, lastKind, resetAt } of health) {
    if (state !== 'open' || !openUntil) continue
    const row = rows.get(harness) ?? { harness, active: 0 }
    // 同一个执行器有几个模型在冷却时，报最晚恢复的那个
    if (!row.cooling || row.cooling.until < openUntil) row.cooling = { ...(model ? { model } : {}), kind: lastKind ?? '环境不可用', until: openUntil, ...(resetAt ? { vendorReset: true } : {}) }
    rows.set(harness, row)
  }
  return {
    space,
    active: active.sort((a, b) => a.since - b.since).map(item => ({ ...entryOf(item), harness: item.harness })),
    waiting: waiting.map(item => ({ ...entryOf(item), reason: item.reason })),
    harnesses: [...rows.values()].sort((a, b) => a.harness.localeCompare(b.harness)),
    records: tallies.sort((a, b) => a.role.localeCompare(b.role) || b.total - a.total),
  }
}
