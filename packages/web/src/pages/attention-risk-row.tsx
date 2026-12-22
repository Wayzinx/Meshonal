import { useRef, useState } from 'react'
import { BellOff, Clock, EyeOff } from 'lucide-react'
import type { NeedItem, RiskStateRequest } from '@meshonal/core'
import { invalidate, useSource } from '../api'
import { NeedRow } from '../components/need-list'
import { SNOOZE, snoozeUntil } from '../components/steward/risk-card'
import { Menu, toast } from '../components/ui'

/** 风险没有"批准"可点：处理完它自己会消失；暂时不想管时在这里推迟或忽略。 */
export function RiskNeedRow({ need, className }: { need: NeedItem; className?: string }) {
  const ds = useSource()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const setState = async (body: RiskStateRequest, done: string) => {
    setBusy(true)
    try {
      await ds.setRiskState(need.ref!, body)
      invalidate()
      toast(done, { body: need.title, undo: async () => { await ds.setRiskState(need.ref!, { state: 'open' }); invalidate() } })
    } catch (error) {
      toast('操作失败', { tone: 'failed', body: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }
  return (
    <NeedRow need={need} showRequirement={false} className={className}>
      <button ref={button} type="button" className="btn btn-ghost btn-icon btn-sm" aria-haspopup="menu" aria-label={`推迟或忽略「${need.title}」`} title="推迟或忽略" disabled={busy} onClick={() => setOpen(true)}>
        <BellOff aria-hidden />
      </button>
      <Menu open={open} onClose={() => setOpen(false)} anchor={button} placement="bottom-end" ariaLabel="推迟或忽略这条风险"
        items={[
          ...SNOOZE.map((option, i) => ({ id: option.id, label: option.label, icon: Clock, section: i === 0 ? '到时候再提醒' : undefined, onSelect: () => void setState({ state: 'snoozed', until: snoozeUntil(option) }, `${option.label}再提醒`) })),
          { id: 'ignore', label: '忽略，不再提醒', icon: EyeOff, separator: true, onSelect: () => void setState({ state: 'ignored' }, '已忽略这条风险') },
        ]} />
    </NeedRow>
  )
}
