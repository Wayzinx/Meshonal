import { useState } from 'react'
import { useAsync, type DataSource, type SpaceDevices } from '../../api/index.js'
import { Link } from '../../lib/router.js'
import { runtimePath } from './runtime-inventory.js'
import { InstallLink, type Pairing } from './connect-dialog.js'

export function PersonalDevices({ source, data, hub, admin, refresh }: { source: DataSource; data: SpaceDevices; hub: string; admin: boolean; refresh: () => void }) {
  const [pairing, setPairing] = useState<Pairing>()
  const [target, setTarget] = useState<{ nodeId: string; harness: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const jobs = useAsync(() => source.personalDeviceJobs!(), [data.spaceId, source])
  const execute = async (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await fn(); refresh(); jobs.reload() }
    catch (err) { setError(err instanceof Error ? err.message : '操作失败') }
    finally { setBusy(false) }
  }
  return <section className="card device-protocol">
    <h2>单独绑到本空间的个人设备</h2>
    <p>以前按空间单独绑定的，照旧能用。新的电脑在「我的设备」登记一次，再用「借出我的设备」借给空间，不用每个空间都绑。</p>
    {error && <p role="alert">{error}</p>}
    <ul className="device-list">{data.devices.filter(d => d.personal).map(d => {
      const access = d.personal!
      return <li key={d.nodeId}>
        <div className="device-main"><strong>{d.displayName ?? d.nodeId}</strong><span>{!access.approved ? '待管理员批准' : d.status === 'pending' ? '待配对' : d.status === 'online' ? '在线' : '离线'} · {access.allowedAgents.join('、')}</span></div>
        <div className="device-row-actions">
          {access.mine && access.approved && <Link className="btn btn-sm" to={runtimePath(d)}>查看 Harness 与模型</Link>}
          {admin && !access.approved && <button className="btn btn-sm" disabled={busy} onClick={() => void execute(() => source.approvePersonalDevice!(d.nodeId))}>批准</button>}
          {access.mine && access.approved && d.status === 'pending' && <button className="btn btn-sm" disabled={busy} onClick={() => void execute(async () => {
            const code = await source.personalDeviceCode!(d.nodeId)
            if (code.displayName && code.platform) setPairing({ ...code, displayName: code.displayName, platform: code.platform, hub, spaceId: data.spaceId, personal: true })
          })}>领取配对码</button>}
          {access.mine && d.status === 'online' && !d.workspaceModes?.includes('worktree') && <span>请从专用 Git 项目目录启动 Link</span>}
          {access.mine && d.status === 'online' && d.workspaceModes?.includes('worktree') && d.agents?.filter(a => a.available).map(a => <button className="btn btn-sm" key={a.harness} disabled={busy} onClick={() => setTarget({ nodeId: d.nodeId, harness: a.harness })}>使用 {a.displayName ?? a.harness}</button>)}
          {(access.mine || admin) && <button className="btn btn-sm" disabled={busy} onClick={() => void execute(async () => { await source.revokePersonalDevice!(d.nodeId); if (pairing?.nodeId === d.nodeId) setPairing(undefined); if (target?.nodeId === d.nodeId) setTarget(undefined) })}>撤销</button>}
        </div>
      </li>
    })}</ul>
    {pairing && <div><button className="btn btn-sm" onClick={() => setPairing(undefined)}>关闭配对说明</button><InstallLink pairing={pairing} /></div>}
    {target && <form className="device-form" onSubmit={event => {
      event.preventDefault(); const prompt = String(new FormData(event.currentTarget).get('prompt'))
      void execute(async () => { await source.startPersonalDeviceJob!(target.nodeId, { harness: target.harness, prompt }); setTarget(undefined) })
    }}><label>交给 {target.harness} 的任务 <textarea className="input" name="prompt" required /></label><div><button className="btn" disabled={busy}>提交</button> <button className="btn" type="button" onClick={() => setTarget(undefined)}>取消</button></div></form>}
    <h3>我的任务</h3><button className="btn btn-sm" onClick={jobs.reload}>刷新任务</button>
    {jobs.error && <p role="alert">{jobs.error.message}</p>}
    <ul>{jobs.data?.slice().reverse().map(job => <li key={job.id}>{job.harness} · {{ queued: '排队中', running: '执行中', succeeded: '完成', failed: '失败' }[job.status]}{job.result && <pre>{job.result}</pre>}</li>)}</ul>
  </section>
}
