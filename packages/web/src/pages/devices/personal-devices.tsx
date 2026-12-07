import { useState, type FormEvent } from 'react'
import { useAsync, type DataSource, type SpaceDevices } from '../../api/index.js'
import { Link } from '../../lib/router.js'
import { runtimePath } from './runtime-inventory.js'
import { InstallLink, type Pairing } from './connect-dialog.js'
import { SelectMenu } from '../../components/ui.js'

const agents = [['antigravity', 'AGY'], ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['gemini-cli', 'Gemini CLI'], ['opencode', 'OpenCode'], ['pi', 'Pi']] as const

export function PersonalDevices({ source, data, hub, admin, refresh }: { source: DataSource; data: SpaceDevices; hub: string; admin: boolean; refresh: () => void }) {
  const [pairing, setPairing] = useState<Pairing>()
  const [target, setTarget] = useState<{ nodeId: string; harness: string }>()
  const [platform, setPlatform] = useState<'mac' | 'linux'>('mac')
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
  const request = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const selected = form.getAll('agent').map(String)
    if (!selected.length) { setError('至少选择一个 Agent'); return }
    void execute(() => source.requestPersonalDevice!({ displayName: String(form.get('name')), platform, agents: selected }))
  }
  return <section className="card device-protocol">
    <h2>我的设备</h2>
    <p>设备仅供本人在这个项目中使用。请在设备的专用 Git 项目目录配对；不需要向 Hub 提供厂商账号或 API Key。任务在独立 worktree 执行，页面只查看结果，不自动合并改动。</p>
    <form className="device-form" onSubmit={request}>
      <label>设备名称 <input className="input" name="name" required maxLength={64} /></label>
      <label>平台 <SelectMenu ariaLabel="平台" value={platform} fullWidth onChange={setPlatform} options={[{ value: 'mac', label: 'Mac' }, { value: 'linux', label: 'Linux / Devbox' }]} /></label>
      <fieldset><legend>允许使用的 Agent</legend>{agents.map(([id, label]) => <label key={id}><input name="agent" type="checkbox" value={id} /> {label} </label>)}</fieldset>
      <button className="btn" disabled={busy}>申请绑定</button>
    </form>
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
