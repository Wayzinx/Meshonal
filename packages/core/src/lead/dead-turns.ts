import type { ProjectStores } from '../interfaces.js'
import { runLiveness, withRunLease } from '../engine/lease.js'
import { runHeads } from '../store/run-heads.js'

const ERROR = '执行它的进程已经退出，这一轮没有做完'

/**
 * 进程没了的 Lead 回合不能续跑，状态却一直停在 running。空间载入时把它们记为失败。
 * 工作流和临时任务可以续跑，不动：界面按"已中断"显示，由人决定要不要继续。
 */
export async function settleDeadLeadTurns(stores: ProjectStores): Promise<string[]> {
  const settled: string[] = []
  for (const head of await runHeads(stores.meshonalDir)) {
    if (head.workflowId !== 'lead' || await runLiveness(stores, head.runId, head) !== 'interrupted') continue
    await withRunLease(stores, head.runId, async () => {
      const state = await stores.runs.get(head.runId)
      if (state?.status !== 'running') return
      // 结束时间按最后一条事件算；记成现在，停机的几天就都成了这一轮的耗时
      const endedAt = (await stores.events.read(head.runId)).at(-1)?.ts ?? state.startedAt
      state.status = 'failed'
      state.endedAt = endedAt
      for (const node of Object.values(state.nodes)) {
        if (!['running', 'ready', 'waiting_human'].includes(node.status)) continue
        Object.assign(node, { status: 'failed', endedAt, error: ERROR })
      }
      await stores.runs.save(state)
      await stores.events.append(head.runId, { type: 'run.finished', actor: { type: 'system', id: 'engine' }, data: { status: 'failed' } })
      settled.push(head.runId)
    })
  }
  return settled
}
