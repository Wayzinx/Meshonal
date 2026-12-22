import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUpRight, ChevronRight, ExternalLink, Laptop, Plus, RotateCw, Share2 } from 'lucide-react'
import { useAsync, useMemberName, useSource, type DeviceSshRequest, type SpaceDevice } from '../../api/index.js'
import type { ComputerDetails } from '../../api/devices.js'
import { useCrumbs } from '../../components/layout.js'
import { Dialog, PageHeader, Skeleton, SkeletonRows } from '../../components/ui.js'
import { actingUserHeader, currentPlatformIdentity, setActingUser, subscribeActingUser } from '../../lib/acting-user.js'
import { Link, useLocation } from '../../lib/router.js'
import { splitSpace } from '../../lib/space.js'
import { ConnectDialog, DeviceTime, type Pairing } from './connect-dialog.js'
import { openMyDevices } from '../solo/my-devices.js'
import { DeviceAgentsPanel, ProbeDeviceButton } from './device-agents.js'
import { GRANT_SCOPE, LendDialog } from './lend-form.js'
import { authDenied, canManageDevices, deviceError, deviceIdentityStep, DEVICE_ID, hubAddress, LINK_HARNESS_LABELS, LINK_HARNESS_SET, PLATFORM_LABEL, ROLE_LABELS, SSH_STATE_LABELS } from './model.js'
import { deviceStatus, hubRows, runtimePath } from './runtime-inventory.js'
import { PersonalDevices } from './personal-devices.js'
import { REQUEST_MS, useDevices } from './use-devices.js'
import './devices.css'

const TITLE = '设备与 Agent'
const SOURCE_LABEL: Record<SpaceDevice['source'], string> = { env: '环境变量管理', link: 'Link 配对接入', ssh: 'SSH 托管直连' }
const explicitUser = (spaceId?: string) => actingUserHeader(false, spaceId)['x-meshonal-user']

export function DevicesPage() {
  const { spaceId } = useLocation()
  const user = useSyncExternalStore(subscribeActingUser, () => explicitUser(spaceId))
  useCrumbs([{ label: TITLE }], [])
  return <DevicesSession key={JSON.stringify([spaceId, user])} spaceId={spaceId} user={user} />
}

function DevicesSession({ spaceId, user }: { spaceId?: string; user?: string }) {
  const root = useSource()
  const source = spaceId ? root.forSpace(spaceId) : root
  const isCurrent = useCallback(() => {
    const scope = splitSpace(location.pathname)
    return scope.rest === '/devices' && scope.spaceId === spaceId && explicitUser(spaceId) === user
  }, [spaceId, user])
  const gateway = currentPlatformIdentity()?.mode === 'gateway'
  const canReadFleet = source.mock || gateway || Boolean(user && user !== 'web')
  const { data, error, loading, refresh } = useDevices(source, spaceId, isCurrent, canReadFleet)
  const viewer = useAsync(() => source.me(), [spaceId, user])
  const local = useAsync(() => source.harnesses(), [spaceId, user])
  const machine = useAsync(async () => (await source.agentSetup?.())?.machine, [spaceId, user])
  const detected = local.data && hubRows(local.data)
  const [dialog, setDialog] = useState<'link' | SpaceDevice>()
  const [pairing, setPairing] = useState<Pairing>()
  const [sshResult, setSshResult] = useState<SpaceDevice>()
  const [pairedNode, setPairedNode] = useState<string>()
  const [expired, setExpired] = useState(false)
  const [busy, setBusy] = useState(false)
  const [writeError, setWriteError] = useState<string>()
  const [revoked, setRevoked] = useState<string>()
  const request = useRef<AbortController | undefined>(undefined)

  const me = viewer.error ? undefined : viewer.data
  const isOwner = me?.member?.role === 'owner'
  const step = source.mock ? undefined : deviceIdentityStep(me, user, gateway)
  const nameOf = useMemberName()
  // 第一阶段单独绑到空间的个人设备：还有就照旧显示，不再新增
  const hasPersonal = gateway && me?.member && me.member.role !== 'viewer' && data?.devices.some(device => device.personal)
  const canLend = !source.mock && !step && me?.member && me.member.role !== 'viewer' && source.lendMyDevice
  const [lending, setLending] = useState<{ deviceId?: string }>()
  const canManage = !step && canManageDevices(me, user, source.mock) && !!data
  const hub = hubAddress(location.origin)
  const closing = useCallback(() => {
    request.current?.abort()
    request.current = undefined
    setBusy(false)
    setDialog(undefined)
    setPairing(undefined)
    setSshResult(undefined)
    setExpired(false)
    setPairedNode(undefined)
    setWriteError(undefined)
  }, [])

  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => { if (!canManage) closing() }, [canManage, closing])
  useEffect(() => {
    if (!pairing) return
    const timer = window.setTimeout(() => {
      setPairing(undefined)
      setExpired(true)
      void refresh()
    }, Math.max(0, Date.parse(pairing.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [pairing, refresh])

  const write = async <T,>(operation: 'link' | 'ssh' | 'reconnect' | 'revoke', send: (signal: AbortSignal) => Promise<T>, success: (value: T) => void) => {
    if (!canManage || !isCurrent() || request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setWriteError(undefined)
    setRevoked(undefined)
    try {
      const value = await send(AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_MS)]))
      if (controller.signal.aborted || !isCurrent()) return
      success(value)
      void refresh(true)
    } catch (error) {
      if (controller.signal.aborted || !isCurrent()) return
      setWriteError(deviceError(error, operation))
      if (authDenied(error)) viewer.reload()
    } finally {
      if (request.current === controller) {
        request.current = undefined
        if (isCurrent()) setBusy(false)
      }
    }
  }

  const link = (computer: ComputerDetails) => {
    if (!data) return
    void write('link', (signal) => source.createDeviceLink(computer, signal), (value) => {
      if (!DEVICE_ID.test(value.nodeId ?? '') || value.displayName !== computer.displayName || value.platform !== computer.platform || !LINK_HARNESS_SET.has(value.harness) || !value.code || !(Date.parse(value.expiresAt) > Date.now())) {
        setWriteError('Hub 未返回有效的配对码。请刷新设备列表，检查是否已登记，再重试。')
        return
      }
      setPairing({ ...value, ...computer, harness: value.harness, tags: value.tags ?? computer.tags, hub, spaceId: data.spaceId })
      setPairedNode(value.nodeId)
    })
  }
  const connectSsh = (payload: DeviceSshRequest) => {
    if (!data) return
    void write('ssh', (signal) => source.createSshDevice(payload, signal), (value) => {
      setSshResult(value)
      setPairedNode(value.nodeId)
    })
  }
  const reconnect = (device: SpaceDevice) => void write('reconnect', (signal) => source.reconnectDevice(device.nodeId, signal), () => {})
  const updateNode = (device: SpaceDevice) => {
    if (!source.updateDevice) return
    void write('reconnect', (signal) => source.updateDevice!(device.nodeId, signal), () => {})
  }
  const updateAll = () => {
    if (!source.updateAllDevices) return
    void write('reconnect', (signal) => source.updateAllDevices!(signal), () => {})
  }
  const sharedDevices = data?.devices.filter(device => !device.personal) ?? []
  const hasUpdatable = sharedDevices.some(d => d.updateAvailable && d.canSelfUpdate !== false)
  const connected = data?.devices.find(device => device.nodeId === pairedNode && (device.source === 'ssh' ? device.status === 'online' : device.status !== 'pending'))
  useEffect(() => {
    if (connected) { setPairing(undefined); setSshResult(undefined); setExpired(false) }
  }, [connected])
  const revokeTarget = dialog && dialog !== 'link' ? dialog : undefined
  const revoke = (device: SpaceDevice) => void write('revoke', (signal) => source.revokeDevice(device.nodeId, signal), () => {
    closing()
    setRevoked(device.displayName ?? device.nodeId)
  })
  const removeLent = (device: SpaceDevice) => void write('revoke', (signal) => source.removeLentDevice!(device.nodeId, signal), () => {
    closing()
    setRevoked(device.displayName ?? device.nodeId)
  })
  const refreshPage = () => { void refresh(); viewer.reload(); local.reload(); machine.reload() }

  const accessBanner = source.mock ? <p>演示数据只读。连接真实 Hub 后可管理设备。</p>
    : viewer.error ? <p role="alert">无法确认空间身份，请刷新后重试。</p>
    : step === 'register' ? <>
      <p>本机 Agent 无需配对。要接入团队电脑，请先在空间成员里添加一位所有者（owner），保存后回到这里确认身份。</p>
      <Link to="/settings?tab=members" className="btn btn-sm">添加空间所有者</Link>
    </> : step === 'confirm' && me ? <>
      <p>本机 Agent 无需配对。确认成员身份后，可查看团队设备{isOwner && '并添加电脑'}。</p>
      <button type="button" className="btn btn-sm" onClick={() => setActingUser(me.id)}>确认使用 {me.name} 的身份</button>
    </> : step === 'select' ? <>
      <p>查看团队设备需要已登记的空间成员身份。</p>
      <Link to="/attention" className="btn btn-sm">前往待办选择「我是」</Link>
    </>
    : me && !isOwner ? <p>添加和撤销团队设备仅限空间 Owner。{canLend && '自己的电脑可以用「借出我的设备」借给这个空间。'}</p>
    : null

  return (
    <div className="page devices-page">
      <PageHeader title={TITLE} description="查看本机 Hub 和已接入电脑上的 Agent。" actions={<>
        <button type="button" className="btn" onClick={refreshPage} disabled={loading}><RotateCw aria-hidden /> 刷新</button>
        {canManage && hasUpdatable && <button type="button" className="btn" disabled={busy} onClick={updateAll}>全部升级 Link</button>}
        {canLend && <button type="button" className={canManage ? 'btn' : 'btn btn-primary'} onClick={() => { setRevoked(undefined); setLending({}) }}><Share2 aria-hidden /> 借出我的设备</button>}
        {canManage && <button type="button" className="btn btn-primary" onClick={() => { setRevoked(undefined); setDialog('link') }}><Plus aria-hidden /> 添加电脑</button>}
      </>} />

      <dl className="device-context">
        <div><dt>Hub 地址</dt><dd><code>{hub}</code></dd></div>
        <div><dt>当前空间</dt><dd>{data || spaceId ? <code>{data?.spaceId ?? spaceId}</code> : '默认空间'}</dd></div>
        <div><dt>当前身份</dt><dd>{viewer.error ? '无法确认' : me ? <>
          {me.name} <span className="device-meta">{step === 'register' ? '本机临时身份' : me.member ? ROLE_LABELS[me.member.role] : '非空间成员'}</span>
        </> : <span role="status" aria-label="正在确认身份"><Skeleton w={100} /></span>}</dd></div>
      </dl>

      {accessBanner && <div className="device-access">{accessBanner}</div>}

      <section className="card devices-inventory" aria-labelledby="device-inventory-title">
        <header className="device-inventory-head"><h2 id="device-inventory-title">执行设备</h2><span className="device-meta">{data && !error ? `${sharedDevices.length + 1} 台设备` : '本机 1 台'}</span></header>
        {error && <p className="device-error device-load-error" role="alert">{data ? '刷新失败，列表为上次读取的状态。' : '无法读取设备列表。'}{error}</p>}
        {revoked && <p className="device-revoked" role="status">已撤销 <code>{revoked}</code> 的连接。</p>}
        <ul className="device-list">
          <li>
            <div className="device-main">
              <strong>本机 Hub{machine.data && <> · <code>{machine.data.name}</code></>}</strong>
              <span className="device-meta">运行 Hub 的电脑，无需配对。</span>
              {local.error ? <span className="device-error">本机 Harness 清单读取失败，请刷新重试。</span>
                : detected ? <span className="device-meta">{detected.length ? `检测到 ${detected.length} 个 Harness：${detected.map(h => h.name).join('、')}` : '尚未检测到可用的本机 Harness。'}</span>
                : <Skeleton w={140} h={12} />}
            </div>
            <div className="device-row-actions">
              <span className="device-status" data-status="online">本机直连</span>
              <Link to={runtimePath()} className="btn btn-sm">查看 Harness 与模型 <ArrowUpRight aria-hidden /></Link>
            </div>
          </li>
          {sharedDevices.map((device) => <li key={device.nodeId}>
          <div className="device-main">
            <strong>{device.displayName ?? device.nodeId}</strong>
            <span className="device-meta">
              {device.platform && <>{PLATFORM_LABEL[device.platform]} · </>}
              {device.lent ? <>{device.lent.by === me?.id ? '你' : nameOf(device.lent.by)}借出 · {GRANT_SCOPE[device.lent.scope].label}</>
                : <>模式：{LINK_HARNESS_LABELS[device.harness] ?? device.harness} · {SOURCE_LABEL[device.source]}</>}
              {device.maxConcurrency && device.maxConcurrency > 1 ? <> · {device.lent?.activeCount ?? device.activeJobs?.length ?? 0}/{device.maxConcurrency} 并发槽位</> : null}
              {!device.lent && device.workspaceModes?.includes('worktree') ? <> · 支持 Worktree 隔离</> : null}
            </span>
            {device.lent && <span className="device-meta">{device.lent.dir ? <>目录：<code>{device.lent.dir}</code>，每件活在单独的 worktree 里做</> : '借出的目录不在了，机主要重新选一个'}</span>}
            {device.ssh && (
              <span className="device-meta">
                SSH：<code>{device.ssh.target}{device.ssh.port ? `:${device.ssh.port}` : ''}</code> · 目录：<code>{device.ssh.projectDir}</code>
                {device.sshState && device.status !== 'online' ? <> · {SSH_STATE_LABELS[device.sshState]}</> : null}
              </span>
            )}
            {device.sshError && device.status !== 'online' && <span className="device-error" role="alert">{device.sshError}</span>}
            <DeviceAgentsPanel device={device} source={source} canManage={canManage && !device.lent} onChanged={() => void refresh(true)} />
            {device.tags && device.tags.length > 0 && (
              <div className="device-chips" aria-label="设备标签">
                {device.tags.map((tag) => <span key={tag} className="device-tag">#{tag}</span>)}
              </div>
            )}
            {device.activeJobs && device.activeJobs.length > 0
              ? <span className="device-meta">运行中：{device.activeJobs.map(j => `${j.harness}(${j.id})`).join('、')}</span>
              : device.jobId && <span className="device-meta">任务：<code>{device.jobId}</code></span>}
            {device.linkVersion && (
              <span className="device-meta">
                Link 版本：<code>{device.linkVersion}</code>
                {device.updateState === 'pending' ? ' · 等待空闲升级…' : device.updateAvailable ? ' · 有新版可升级' : ''}
              </span>
            )}
            {device.updateError && <span className="device-error" role="alert">{device.updateError}</span>}
            {device.lastSeenAt && <span className="device-meta">最后在线：<DeviceTime value={device.lastSeenAt} /></span>}
            {device.status === 'pending' && device.expiresAt && <span className="device-meta">配对截止：<DeviceTime value={device.expiresAt} /></span>}
          </div>
          <div className="device-row-actions">
            <span className="device-status" data-status={device.status}>{deviceStatus[device.status]}</span>
            <Link className="btn btn-sm" to={runtimePath(device)}>查看 Harness 与模型 <ArrowUpRight aria-hidden /></Link>
            {device.lent?.by === me?.id && canLend && <button type="button" className="btn btn-sm" onClick={() => setLending({ deviceId: device.nodeId })}>改借出范围</button>}
            {canManage && device.lent && device.lent.by !== me?.id && <button type="button" className="btn btn-sm" aria-label={`把 ${device.displayName ?? device.nodeId} 移出空间`} onClick={() => setDialog(device)}>移出空间</button>}
            {canManage && !device.lent && <ProbeDeviceButton device={device} source={source} disabled={busy} onStarted={() => void refresh(true)} />}
            {canManage && device.updateAvailable && device.canSelfUpdate !== false && <button type="button" className="btn btn-sm" disabled={busy || device.updateState === 'pending'} onClick={() => updateNode(device)}>{device.updateState === 'pending' ? '排空升级中' : '升级 Link'}</button>}
            {canManage && device.source === 'ssh' && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => reconnect(device)}>重连</button>}
            {canManage && !device.lent && (device.source === 'link' || device.source === 'ssh') && <button type="button" className="btn btn-sm" aria-label={`撤销设备 ${device.displayName ?? device.nodeId} 的连接`} onClick={() => setDialog(device)}>{device.source === 'ssh' ? '断开并移除' : '撤销连接'}</button>}
          </div>
        </li>)}</ul>
        {!data && !error && loading && <div className="device-loading" role="status" aria-label="正在读取远端设备"><SkeletonRows rows={1} /></div>}
        {data && !error && !sharedDevices.length && <p className="device-meta device-inventory-foot">还没有接入别的电脑。{canLend ? '自己的电脑在「我的设备」登记一次，用「借出我的设备」借给空间；' : ''}{canManage ? '团队公用的机器用「添加电脑」接入。' : '本机 Hub 不需要另外注册。'}</p>}
      </section>

      {hasPersonal && data && <PersonalDevices source={source} data={data} hub={hub} admin={isOwner === true} refresh={() => void refresh(true)} />}

      <details className="card device-protocol">
        <summary><ChevronRight aria-hidden className="device-protocol-chev" /> 接入自有 Agent</summary>
        <div className="device-protocol-body">
          <p>已有 Agent 服务可以实现 Worker 协议，由 Hub 管理员通过 <code>MESHONAL_TEAM_NODES</code> 登记空间、节点和 harness。接入后会显示在上方执行设备列表中，在<Link to="/">首页</Link>跟总管说「用某台设备上的某个 Agent 做……」就能派活。</p>
          <a className="device-protocol-link" href="https://github.com/Wayzinx/Meshonal/blob/main/examples/team-delivery/README.md#接入已有的-agent-进程" target="_blank" rel="noreferrer">
            查看 Worker 协议和接入步骤 <ExternalLink aria-hidden />
          </a>
        </div>
      </details>

      {sharedDevices.some(d => d.source === 'env') && <p className="device-note"><Laptop aria-hidden /> 环境变量管理的设备须由 Hub 管理员修改服务配置，不能在本页撤销。</p>}

      <ConnectDialog open={canManage && dialog === 'link'} connected={connected} pairing={pairing} sshResult={sshResult} expired={expired} error={writeError} busy={busy} onClose={closing} onLink={link} onSsh={connectSsh} />
      {canLend && data && <LendDialog open={!!lending} spaceId={data.spaceId} deviceId={lending?.deviceId} onClose={() => setLending(undefined)} onDone={() => void refresh(true)} onAdd={() => openMyDevices(true)} />}
      <Dialog open={canManage && !!revokeTarget} onClose={closing} dismissible={false} className="device-dialog" title={revokeTarget?.lent ? '把借来的设备移出空间？' : '撤销设备连接？'} tone="danger" size="sm"
        footer={<><button type="button" className="btn" onClick={closing}>取消</button><button type="button" className="btn btn-danger" disabled={busy || !revokeTarget} aria-busy={busy}
          onClick={() => { if (revokeTarget) (revokeTarget.lent ? removeLent : revoke)(revokeTarget) }}>{revokeTarget?.lent ? '移出空间' : '撤销连接'}</button></>}>
        {revokeTarget && <p className="device-confirm">{revokeTarget.lent
          ? <><strong>{revokeTarget.displayName ?? revokeTarget.nodeId}</strong> 上由这个空间派的作业会随即停下。机主自己的使用不受影响，也可以再借回来。</>
          : <>设备 <strong>{revokeTarget.displayName ?? revokeTarget.nodeId}</strong> 将不能再连接此空间；重新接入需要新的配对码。</>}</p>}
        {revokeTarget && writeError && <p className="device-error" role="alert">{writeError}</p>}
      </Dialog>
    </div>
  )
}
