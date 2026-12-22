import { useState } from 'react'
import type { GoalDriveAction, GoalDrivePhase, RequirementDetailWithGoal } from '@meshonal/core'
import { Play } from 'lucide-react'
import { useSource } from '../../../api'
import { StatusDot, Switch, toast } from '../../../components/ui'
import { fmtUpcoming } from '../../../lib/format'
import type { Tone } from '../../../lib/status'

const TONE: Partial<Record<GoalDrivePhase, Tone>> = { scheduled: 'running', working: 'running', waiting: 'waiting', idle: 'waiting', blocked: 'failed', error: 'failed' }
/** 自己不会再往下走，要人点一下。 */
const HALTED: ReadonlySet<GoalDrivePhase> = new Set(['idle', 'blocked', 'error'])

/** 持续推进的开关和现状（docs/design/49 §7）：在等什么、为什么停下，停下时可以直接继续。 */
export function DriveBar({ r, onChanged }: { r: RequirementDetailWithGoal; onChanged: () => void }) {
  const ds = useSource()
  const [busy, setBusy] = useState(false)
  const { drive, status } = r.goal
  if (status === 'accepted' || r.status === 'archived') return null

  const control = async (action: GoalDriveAction) => {
    setBusy(true)
    try {
      await ds.setGoalDrive(r.id, action)
      onChanged()
      if (action === 'enable') toast('已开启持续推进', { body: 'Lead 先核对一遍目标，之后有新进展才接着做。' })
    } catch (e) {
      toast('没能改持续推进', { tone: 'failed', body: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  // 几十秒的冷却不值得说；熔断、频率上限这种要等一阵的才写几点再试
  const retryAt = drive.enabled && drive.nextWakeAt && Date.parse(drive.nextWakeAt) - Date.now() > 60_000 ? drive.nextWakeAt : undefined
  const text = drive.enabled ? drive.reason ?? '马上核对目标'
    : drive.phase === 'paused' && drive.reason ? `已暂停：${drive.reason}` : '开着时，运行结束或待办答完，Lead 会自己接着做下一步；没有新进展不花 Token'
  return (
    <div className="chat-drive">
      <Switch on={drive.enabled} disabled={busy} label={drive.enabled ? '停用持续推进' : '开启持续推进'} onChange={(on) => void control(on ? 'enable' : 'pause')} />
      <b>持续推进</b>
      {drive.enabled && <StatusDot tone={TONE[drive.phase] ?? 'pending'} pulse={drive.phase === 'working'} />}
      <span className="chat-drive-text" title={text}>{text}</span>
      {retryAt && <span className="faint chat-drive-next">{fmtUpcoming(retryAt)} 再试</span>}
      {drive.enabled && HALTED.has(drive.phase) && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void control('resume')} title="让 Lead 现在就核对一遍，接着做下一步">
          <Play />
          继续
        </button>
      )}
    </div>
  )
}
