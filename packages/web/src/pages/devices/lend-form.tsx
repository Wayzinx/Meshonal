import { useState, type FormEvent } from 'react'
import type { DeviceGrant, DeviceGrantScope, UserDevice } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { agentName, agentState, deviceAgents } from '../../components/steward/talk'
import { useMyDevices } from '../../components/steward/use-my-devices'
import { Dialog, EmptyState, ErrorState, Segmented, SelectMenu, SkeletonRows, ToggleChips, toast } from '../../components/ui'
import './lend-form.css'

export const GRANT_SCOPE: Record<DeviceGrantScope, { label: string; hint: string }> = {
  tasks: { label: '单次任务', hint: '空间成员、总管和 Lead 可以派一次性的任务过来。' },
  pipeline: { label: '也跑流水线', hint: '除了单次任务，流水线里要用远端设备的步骤也可以派过来。' },
}

/** 一行话说清借出了什么。 */
export const grantText = (device: UserDevice, grant: DeviceGrant): string => [
  GRANT_SCOPE[grant.scope].label,
  device.dirs?.find((dir) => dir.id === grant.dir)?.label ?? '目录已不在',
  grant.agents.map((id) => agentName(id, device.agents?.find((agent) => agent.harness === id))).join('、'),
].join(' · ')

/**
 * 把自己的一台电脑借给一个空间，或改借出范围（docs/design/43 第二阶段）。
 * 借一个 Git 目录和几个 Agent；用谁的账号、谁的权限跑在提交前写明，由机主确认。
 */
export function LendForm({ device, grant, spaceId, onCancel, onDone }: {
  device: UserDevice
  grant?: DeviceGrant
  /** 从某个空间的页面打开时，只借给这个空间。 */
  spaceId?: string
  onCancel: () => void
  onDone: () => void
}) {
  const ds = useSource()
  const spaces = useAsync((s) => s.spaces(), [])
  const open = (spaces.data ?? []).filter((space) => !device.grants?.some((item) => item.spaceId === space.id))
  const [chosen, setChosen] = useState(grant?.spaceId ?? spaceId)
  const target = chosen ?? open[0]?.id
  const repos = (device.dirs ?? []).filter((dir) => dir.git)
  const agents = deviceAgents(device)
  const [scope, setScope] = useState<DeviceGrantScope>(grant?.scope ?? 'tasks')
  const [dir, setDir] = useState(grant && repos.some((item) => item.id === grant.dir) ? grant.dir : repos[0]?.id)
  const [picked, setPicked] = useState(grant?.agents ?? agents.filter((agent) => agent.available).map((agent) => agent.harness))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const nameOf = (id?: string) => spaces.data?.find((space) => space.id === id)?.name ?? id
  const fixed = grant?.spaceId ?? spaceId

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      toast(done, { tone: 'success' })
      onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!target || !dir || !picked.length || busy) return
    void run(() => ds.lendMyDevice!(device.id, target, { scope, dir, agents: picked }), grant ? '借出范围已更新' : `已把 ${device.displayName} 借给 ${nameOf(target)}`)
  }

  if (!repos.length)
    return (
      <div className="lend">
        <EmptyState compact title="这台电脑还没有能借出的目录" body={device.source === 'local' ? '借出的目录要是 Git 仓库。先在「管理工作目录」里加一个。' : '借出的目录要是 Git 仓库。启动 Link 时用 --dir 加上，设备在线后再来借。'} />
        <div className="lend-foot">
          <button type="button" className="btn btn-sm" onClick={onCancel}>返回</button>
        </div>
      </div>
    )
  return (
    <form className="lend" onSubmit={submit}>
      <div className="ov-field">
        <span className="ov-field-label">借给哪个空间</span>
        {fixed ? <strong>{nameOf(fixed)}</strong>
          : spaces.data && !open.length ? <span className="faint">所有空间都已经借过了，在下面的列表里点开可以改范围。</span>
            : <SelectMenu ariaLabel="借给哪个空间" value={target} fullWidth disabled={!spaces.data} onChange={setChosen} options={open.map((space) => ({ value: space.id, label: space.name }))} />}
      </div>
      <div className="ov-field">
        <span className="ov-field-label">能派什么活</span>
        <Segmented value={scope} onChange={setScope} ariaLabel="能派什么活" options={(Object.keys(GRANT_SCOPE) as DeviceGrantScope[]).map((value) => ({ value, label: GRANT_SCOPE[value].label }))} />
        <span className="ov-field-hint">{GRANT_SCOPE[scope].hint}</span>
      </div>
      <div className="ov-field">
        <span className="ov-field-label">在哪个目录里做</span>
        <SelectMenu ariaLabel="在哪个目录里做" value={dir} fullWidth onChange={setDir} options={repos.map((item) => ({ value: item.id, label: item.label }))} />
        <span className="ov-field-hint">每件活都在单独的 worktree 里做，不碰你正在改的文件，做完也不会自动合并。只有 Git 仓库能借。</span>
      </div>
      <div className="ov-field">
        <span className="ov-field-label">借出哪些 Agent</span>
        <ToggleChips ariaLabel="借出哪些 Agent" value={picked} onChange={setPicked} options={agents.map((agent) => {
          const { ok, note } = agentState(device, agent)
          return { id: agent.harness, label: ok || !note ? agentName(agent.harness, agent) : `${agentName(agent.harness, agent)}（${note}）` }
        })} />
      </div>
      <p className="lend-note">
        别人的任务会用你的账号和额度，命令以你在这台电脑上的系统账号运行。worktree 只隔离代码，不是沙箱。随时可以收回，正在跑的会随即停下。
      </p>
      {error && <p role="alert" className="lend-error">{error}</p>}
      <div className="lend-foot">
        {grant && (
          <button type="button" className="btn btn-danger btn-sm lend-back" disabled={busy} onClick={() => void run(() => ds.takeBackMyDevice!(device.id, grant.spaceId), `已从 ${nameOf(grant.spaceId)} 收回 ${device.displayName}`)}>
            收回
          </button>
        )}
        <button type="button" className="btn btn-sm" onClick={onCancel}>取消</button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !target || !dir || !picked.length}>{grant ? '保存范围' : '确认借出'}</button>
      </div>
    </form>
  )
}

/** 在空间的设备页上借出自己的电脑：先选哪一台，再填范围。 */
export function LendDialog({ open, spaceId, deviceId, onClose, onDone, onAdd }: { open: boolean; spaceId: string; deviceId?: string; onClose: () => void; onDone: () => void; onAdd: () => void }) {
  const mine = useMyDevices(open)
  const usable = (mine.data ?? []).filter((device) => device.status !== 'pending')
  const [chosen, setChosen] = useState<string>()
  const device = usable.find((item) => item.id === (deviceId ?? chosen)) ?? usable.find((item) => item.status === 'online') ?? usable[0]
  return (
    <Dialog open={open} onClose={onClose} title={deviceId ? '改借出范围' : '借出我的设备'} description="电脑只在你的账号下登记一次，借给哪些空间都是同一台、同一份登录。" size="md">
      {mine.error && !mine.data ? <ErrorState error={mine.error} onRetry={mine.reload} compact />
        : mine.data === undefined ? <SkeletonRows rows={3} />
          : !device ? <EmptyState compact title="你还没有登记过电脑" body="先把电脑加到「我的设备」，再借给这个空间。" action={<button type="button" className="btn btn-primary" onClick={onAdd}>添加我的电脑</button>} />
            : <>
              {!deviceId && usable.length > 1 && (
                <div className="ov-field lend-device">
                  <span className="ov-field-label">哪台电脑</span>
                  <SelectMenu ariaLabel="哪台电脑" value={device.id} fullWidth onChange={setChosen} options={usable.map((item) => ({ value: item.id, label: item.displayName }))} />
                </div>
              )}
              <LendForm key={device.id} device={device} spaceId={spaceId} grant={device.grants?.find((item) => item.spaceId === spaceId)} onCancel={onClose} onDone={() => { onDone(); onClose() }} />
            </>}
    </Dialog>
  )
}
