import { useState } from 'react'
import { ArrowUpRight, Check, KeyRound } from 'lucide-react'
import { useSource, type SpaceDevice } from '../../../api/index.js'
import { BrandIcon, harnessIconKey } from '../../../components/brand/brand-icon.js'
import { EmptyState, Skeleton, toast } from '../../../components/ui.js'
import { Link } from '../../../lib/router.js'
import { askSteward } from '../../../lib/ui-store.js'
import type { DeviceRuntimeRow } from '../../devices/runtime-inventory.js'
import { useAccess } from '../access.js'

const STATE = { ready: '已就绪', auth_unknown: '登录未确认', needs_login: '待登录', unavailable: '不可用' }

function ModelList({ row, pending }: { row: DeviceRuntimeRow; pending: boolean }) {
  const [all, setAll] = useState(false)
  if (pending) return <span role="status" aria-label="正在探测模型"><Skeleton w={96} h={12} /></span>
  return <div className="dr-models">
    {(all ? row.models : row.models.slice(0, 3)).map(id => <code className="dr-model" key={id}>{id}</code>)}
    {row.models.length > 3 && <button type="button" className="btn btn-sm btn-ghost" aria-expanded={all} onClick={() => setAll(!all)}>{all ? '收起' : `另 ${row.models.length - 3} 个`}</button>}
    {!row.models.length && !row.modelNote && <span className="faint">{row.state === 'needs_login' ? '登录后可用' : '未列出模型'}</span>}
    {row.modelNote && <small className="dr-model-note faint">{row.modelNote}</small>}
  </div>
}

function QueryModels({ device, agent, refresh }: { device: SpaceDevice; agent: string; refresh: () => void }) {
  const source = useSource()
  const access = useAccess(device.personal ? 'member' : 'owner', '查询设备模型')
  const [sending, setSending] = useState(false)
  const tasks = device.setupTasks?.filter(t => t.agent === agent && t.kind === 'list-models') ?? []
  const latest = tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  const pending = tasks.some(t => t.status === 'queued' || t.status === 'running')
  // 借来的设备归机主管，空间这边不能去探测
  if (!access.ok || source.mock || !source.probeDeviceAgent || device.lent) return null
  return <><button className="btn btn-sm btn-ghost" type="button" disabled={pending || sending} onClick={async () => {
    setSending(true)
    try {
      await source.probeDeviceAgent!(device.nodeId, agent, { listModels: true })
      refresh()
      toast('已请求设备上报模型')
    } catch (err) { toast('无法查询设备模型', { tone: 'failed', body: (err as Error).message }) }
    finally { setSending(false) }
  }}>{pending || sending ? '已请求查询' : '查询模型'}</button>
    {!pending && latest?.status === 'failed' && <small className="dr-model-note faint" role="alert">{latest.error ?? '设备查询失败，请重试。'}</small>}
    {!pending && latest?.status === 'succeeded' && !latest.models?.length && <small className="dr-model-note faint">设备未返回模型 ID，可使用 Agent 默认模型。</small>}
  </>
}

export function RuntimeList({ rows, device, refresh, pendingModels = false }: { rows: DeviceRuntimeRow[]; device?: SpaceDevice; refresh?: () => void; pendingModels?: boolean }) {
  const access = useAccess('member', '使用设备')
  return <section className="settings-section dr-inventory">
    <div className="section-head"><h2 className="section-title">设备上的 Harness</h2><span className="faint num">{rows.length}</span></div>
    {rows.length ? <ul className="card dr-list">{rows.map(row => {
      const ready = row.state === 'ready' || row.state === 'auth_unknown'
      const canUse = access.ok && !device?.personal && ready
      const where = device?.displayName ?? device?.nodeId
      return <li key={row.id}>
        <div className="dr-name"><span className="dr-icon"><BrandIcon k={row.icon ?? harnessIconKey(row)} label={row.name} size={19} /></span>
          <div><strong>{row.name}</strong><small className="faint">{row.note ?? row.id}</small></div>
        </div>
        <div className="dr-model-cell"><span className="dr-field-label">自带模型</span>
          <ModelList row={row} pending={pendingModels || !!row.modelsPending} />
          {device && refresh && !row.models.length && device.agents?.some(a => a.harness === row.id && a.available) && <QueryModels device={device} agent={row.id} refresh={refresh} />}
        </div>
        <span className="dr-state" data-state={row.state}>{row.state === 'ready' ? <Check aria-hidden /> : <KeyRound aria-hidden />}{STATE[row.state]}</span>
        <div>{canUse && (where
          ? <button type="button" className="btn btn-sm" aria-label={`让总管把活派给 ${where} 上的 ${row.name}`} onClick={() => askSteward(`用 ${where} 上的 ${row.name} 做：`)}>派活 <ArrowUpRight aria-hidden /></button>
          : <Link className="btn btn-sm" to={`/?harness=${encodeURIComponent(row.id)}`} aria-label={`用本机 Hub 上的 ${row.name} 开个对话`}>对话 <ArrowUpRight aria-hidden /></Link>)}</div>
      </li>
    })}</ul> : <div className="card"><EmptyState compact title={device && !device.agents?.length ? '设备尚未上报 Harness 清单' : '未发现已安装的 Harness'} body={device ? '在设备上配置 Agent，连接后由设备报告；不会改用 Hub 上的模型。' : '在运行 Hub 的电脑上安装并登录 Agent，再刷新此页。'} /></div>}
  </section>
}
