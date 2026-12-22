import { useState } from 'react'
import { Workflow } from 'lucide-react'
import type { RequirementDetailWithGoal, RunDetail } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { BudgetBar } from '../../components/budget-bar'
import { SelectMenu, toast } from '../../components/ui'

/** 运行页签顶部：需求绑定哪条流程作主线，以及主流程这次运行的预算。 */
export function PrimaryWorkflowCard({ r, run, mainRunId, onChanged }: { r: RequirementDetailWithGoal; run?: RunDetail; mainRunId?: string; onChanged: () => void }) {
  const ds = useSource()
  const workflows = useAsync((s) => s.workflows().catch(() => []), []).data ?? []
  const [busy, setBusy] = useState(false)
  const id = r.primaryWorkflowId
  const title = r.primaryWorkflowTitle ?? workflows.find((w) => w.id === id)?.title ?? id

  const pick = async (next: string) => {
    if (busy || next === id) return
    setBusy(true)
    try {
      await ds.updateRequirement(r.id, { primaryWorkflowId: next, primaryRunId: null, reason: `在需求页切换主流程为 ${next}` })
      onChanged()
      invalidate()
      toast('主流程已切换', { body: `需求主线已绑定为「${workflows.find((w) => w.id === next)?.title ?? next}」` })
    } catch (e) {
      toast('切换主流程失败', { tone: 'failed', body: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card runs-primary-card">
      <div className="runs-primary-pick">
        <Workflow aria-hidden />
        <span>主流程</span>
        <SelectMenu ariaLabel="选择需求主流程" value={id} size="sm" disabled={busy || r.status === 'archived'} className="req-primary-select"
          placeholder={title ?? '还没绑定，启动后自动锁定'} onChange={(next) => void pick(next)}
          options={workflows.map((w) => ({ value: w.id, label: w.title, description: w.id !== w.title ? w.id : undefined }))} />
        <span className="faint">顶部的流程进度只看这条流程；子流程和 BTW 会话单独留痕。</span>
      </div>
      <BudgetBar embedded budget={run?.budget} runId={mainRunId} loading={Boolean(mainRunId) && !run} />
    </section>
  )
}
