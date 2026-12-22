import { useCallback, useState, type ReactNode } from 'react'
import { ArrowUpRight, ChevronRight, Laptop, Server } from 'lucide-react'
import { SpaceScope, useAsync, useSource, type SpaceDevice } from '../../../api/index.js'
import { RuntimeList } from './device-runtime-list.js'
import { useRuntimeCatalog } from '../../../components/harness-picker/use-catalog.js'
import { EmptyState, ErrorState, SelectMenu, SkeletonRows } from '../../../components/ui.js'
import { actingUserHeader, currentPlatformIdentity } from '../../../lib/acting-user.js'
import { Link, setQuery, useLocation } from '../../../lib/router.js'
import { deviceStatus, hubRows, remoteRows, runtimeDevices } from '../../devices/runtime-inventory.js'
import { useDevices } from '../../devices/use-devices.js'
import './device-runtime.css'

function HubInventory({ settings }: { settings: ReactNode }) {
  const harnesses = useAsync(ds => ds.harnesses(), [])
  const catalog = useRuntimeCatalog()
  const { query } = useLocation()
  const [advanced, setAdvanced] = useState(() => query.get('routing') === 'system')
  const own = new Map(catalog.data?.harnesses.map(h => [h.id, h.own]))
  const rows = hubRows((harnesses.data ?? []).map(h => ({ ...h, own: own.get(h.id) })))
  return <>
    {harnesses.error ? <ErrorState compact title="无法读取本机 Harness" error={harnesses.error} onRetry={harnesses.reload} />
      : !harnesses.data ? <SkeletonRows rows={3} /> : <RuntimeList rows={rows} pendingModels={!catalog.data && !catalog.error} />}
    {catalog.error && <ErrorState compact title="无法读取本机模型目录" error={catalog.error} onRetry={catalog.reload} />}
    <details className="dr-advanced" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}>
      <summary><ChevronRight aria-hidden /><strong>高级设置</strong><span className="faint">Hub 工具管理与空间模型 API</span></summary>
      {advanced && settings}
    </details>
  </>
}

function RemoteInventory({ device, refresh }: { device: SpaceDevice; refresh: () => void }) {
  if (device.status !== 'online') return <div className="card"><EmptyState compact title={device.status === 'pending' ? '设备尚未完成配对' : '设备已离线'} body={device.status === 'pending' ? '在这台电脑上完成配对后，这里会显示它上报的 Harness 和模型。' : '设备重新连接后会自动更新清单；离线期间不能派发任务。'} /></div>
  return <>
    <RuntimeList rows={remoteRows(device)} device={device} refresh={refresh} />
    {device.personal && <Link className="btn btn-sm" to="/devices">在「我的设备」中使用 <ArrowUpRight aria-hidden /></Link>}
  </>
}

export function DeviceRuntime({ hubSettings }: { hubSettings: ReactNode }) {
  const { spaceId, query } = useLocation()
  const root = useSource()
  const source = spaceId ? root.forSpace(spaceId) : root
  const selected = query.get('device') ?? ''
  const machine = useAsync(async () => selected ? undefined : (await source.agentSetup?.())?.machine, [Boolean(selected), spaceId])
  const canRead = source.mock || !!actingUserHeader(false, spaceId)['x-meshonal-user'] || currentPlatformIdentity()?.mode === 'gateway'
  const isCurrent = useCallback(() => canRead, [canRead])
  const fleet = useDevices(source, spaceId, isCurrent)
  const devices = runtimeDevices(fleet.data?.devices ?? [])
  const device = devices.find(d => d.nodeId === selected)
  const Icon = selected ? Laptop : Server
  return <>
    <section className="dr-picker">
      <div className="dr-pick-line"><Icon aria-hidden /><label htmlFor="runtime-device">执行设备</label>
        <SelectMenu id="runtime-device" ariaLabel="执行设备" value={selected} placeholder="所选设备" onChange={value => setQuery({ device: value || undefined })}
          options={[
            { value: '', label: `本机 Hub${machine.data ? ` · ${machine.data.name}` : ''}`, icon: Server },
            ...devices.map(d => ({ value: d.nodeId, label: `${d.displayName ?? d.nodeId} · ${d.personal ? '我的设备 · ' : d.lent ? '借来的 · ' : ''}${deviceStatus[d.status]}`, icon: Laptop })),
          ]} />
        <Link to="/devices" className="btn btn-sm">管理设备 <ArrowUpRight aria-hidden /></Link>
      </div>
      <p>{!selected ? '直接使用 Hub 所在电脑上的 Agent 登录态，无需为每个空间重填 API Key。' : '只显示所选设备上报的 Harness 和模型，使用设备已有的登录态。'}</p>
      {!canRead && <p>要查看远端设备，请先在「设备与 Agent」确认空间成员身份。</p>}
      {fleet.error && <p role="alert">{fleet.error} <button type="button" className="btn btn-sm btn-ghost" onClick={() => void fleet.refresh()}>重试</button></p>}
    </section>
    {!selected ? <SpaceScope spaceId={spaceId}><HubInventory settings={hubSettings} /></SpaceScope>
      : device && !fleet.error ? <SpaceScope spaceId={spaceId}><RemoteInventory key={device.nodeId} device={device} refresh={() => void fleet.refresh(true)} /></SpaceScope>
      : canRead && fleet.loading && !fleet.data && !fleet.error ? <SkeletonRows rows={3} />
      : <EmptyState compact title="无法查看所选设备" body="请检查设备是否仍在这个空间，以及当前身份是否有权使用。" />}
  </>
}
