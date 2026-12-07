import { useEffect, useRef, useState, type FormEvent } from 'react'
import { CheckCircle2, Copy, Download, Folder, FolderGit2, MoreHorizontal, Pencil, Plus, RefreshCw, Settings2, Smartphone, Trash2 } from 'lucide-react'
import type { UserDevice, UserDevicePairing } from '@meshonal/core'
import { invalidate, useSource, type AsyncState } from '../../api'
import { MobilePairDialog } from '../../components/mobile-pair-modal'
import { agentName, agentState, deviceAgents, deviceStatusText } from '../../components/steward/talk'
import { AgentIcon, agentGlyph } from '../../components/steward/talk-picker'
import { useMyDevices } from '../../components/steward/use-my-devices'
import { Dialog, Drawer, EmptyState, ErrorState, Menu, Segmented, SkeletonRows, StatusDot, toast, type MenuItem } from '../../components/ui'
import { fmtRelative } from '../../lib/format'
import { navigate, setQuery } from '../../lib/router'
import { personalSteward, splitSpace } from '../../lib/space'
import { LINK_DOWNLOAD, PLATFORM_LABEL, hubAddress, linkCommand, linkDownloadCommand, linkHub, loopbackHub } from '../devices/model'
import './my-devices.css'

/** 在管家页就只改地址参数（不丢当前会话）；在别的页面先回管家页。 */
function onSoloPage(): boolean {
  const { rest } = splitSpace(location.pathname)
  return personalSteward(location.pathname) && (rest === '/personal' || rest === '/solo')
}

export function openMyDevices(add?: boolean) {
  if (onSoloPage()) setQuery({ drawer: 'devices', pair: add ? 'new' : undefined }, { replace: false })
  else navigate(`/personal?drawer=devices${add ? '&pair=new' : ''}`)
}

/** 开一个新对话，「跟谁对话」预先选好这台设备上的这个 Agent。 */
export function talkTo(device: string, agent: string) {
  const params = { device, agent }
  if (onSoloPage()) setQuery({ ...params, thread: undefined, focus: undefined, drawer: undefined, pair: undefined }, { replace: false })
  else navigate(`/personal?${new URLSearchParams(params)}`)
}

const statusTone = (d: UserDevice) => (d.status === 'online' ? 'success' : d.status === 'pending' ? 'waiting' : 'stale')

function RailDevice({ device }: { device: UserDevice }) {
  const row = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const agents = deviceAgents(device)
  const items: MenuItem[] = [
    ...agents.map((agent, i) => {
      const state = agentState(device, agent)
      return { id: agent.harness, section: i === 0 ? '开个新对话' : undefined, icon: agentGlyph(agent.harness), label: agentName(agent.harness, agent), description: state.note, disabled: !state.ok, onSelect: () => talkTo(device.id, agent.harness) }
    }),
    { id: 'manage', label: '设备详情与配对…', icon: Settings2, separator: agents.length > 0, onSelect: () => openMyDevices() },
  ]
  return (
    <>
      <button ref={row} type="button" className="sb-req sb-device" aria-haspopup="menu" aria-expanded={open} title={`${device.displayName}：${deviceStatusText(device)}`} onClick={() => setOpen(true)}>
        <StatusDot tone={statusTone(device)} pulse={!!device.activeCount} />
        <span className="truncate">{device.displayName}</span>
        <span className="sb-count num">{deviceStatusText(device)}</span>
      </button>
      <Menu open={open} onClose={() => setOpen(false)} anchor={row} items={items} ariaLabel={device.displayName} minWidth={220} />
    </>
  )
}

/** 管家侧栏底部的我的设备（docs/design/46 §4）：在线状态和在跑数；点一台选上面的 Agent 开新对话。服务端不支持时不显示。 */
export function RailDevices() {
  const q = useMyDevices(true, 20_000)
  if (q.data === null || (q.error && !q.data)) return null
  return (
    <div className="sb-section sb-devices">
      <div className="sb-section-title sb-devices-head">
        <button type="button" className="btn btn-ghost btn-xs" aria-haspopup="dialog" onClick={() => openMyDevices()}>
          我的设备
        </button>
        <button type="button" className="btn btn-ghost btn-icon btn-xs" aria-label="添加电脑" title="添加电脑" onClick={() => openMyDevices(true)}>
          <Plus />
        </button>
      </div>
      {!q.data ? (
        <SkeletonRows rows={1} />
      ) : q.data.length ? (
        q.data.map((d) => <RailDevice key={d.id} device={d} />)
      ) : (
        <button type="button" className="sb-req sb-device" onClick={() => openMyDevices(true)}>
          <Plus aria-hidden />
          <span className="truncate">添加我的电脑</span>
        </button>
      )}
    </div>
  )
}

function CopyRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      toast(`已复制${label}`, { tone: 'success', duration: 2000 })
    } catch {
      toast('浏览器不允许复制，请手动选中复制', { tone: 'failed' })
    }
  }
  return (
    <div className="mydev-copy">
      <div className="mydev-copy-head">
        <span>{label}</span>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copy()}>
          <Copy aria-hidden /> 复制
        </button>
      </div>
      <code className="mydev-copy-value" data-private={secret || undefined}>{value}</code>
    </div>
  )
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** 配对步骤：下载 Link → 在要干活的目录启动 → 粘贴配对码；设备连上后这里直接变成「已连上」。 */
function AccountPairing({ pairing, device, onDone, onTalk }: { pairing: UserDevicePairing; device: UserDevice; onDone: () => void; onTalk: (harness: string) => void }) {
  const local = loopbackHub(location.origin)
  const [address, setAddress] = useState(() => hubAddress(location.origin))
  const hub = linkHub(address)
  const ready = device.agents?.filter((a) => agentState(device, a).ok) ?? []
  if (device.status === 'online')
    return (
      <div className="mydev-pairing">
        <p className="mydev-done" role="status">
          <CheckCircle2 aria-hidden /> {device.displayName} 已连上{ready.length ? `，有 ${ready.length} 个 Agent 能用` : '，还没发现能用的 Agent'}
        </p>
        <div className="mydev-agents">
          {ready.map((a) => (
            <button key={a.harness} type="button" className="ui-chip clickable pressable mydev-agent" onClick={() => onTalk(a.harness)}>
              <AgentIcon harness={a.harness} size={12} />
              和 {agentName(a.harness, a)} 对话
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-sm" onClick={onDone}>
          回到设备列表
        </button>
      </div>
    )
  const start = hub && linkCommand(hub, pairing.scope, device.id, { harness: 'auto' })
  const service = hub && `node ~/Downloads/meshonal-link.mjs install-service --hub ${quote(hub)} --space ${quote(pairing.scope)} --node ${quote(device.id)} --harness 'auto'`
  return (
    <div className="mydev-pairing">
      <p className="faint">
        在 {device.displayName}（{PLATFORM_LABEL[device.platform]}）上准备 Node.js 20.12 或更高版本，并登录要用的 Agent（Claude Code、Codex 等）。Hub 不需要你的厂商账号或 API Key。
      </p>
      <label className="ov-field">
        <span className="ov-field-label">Link 连接的 Hub 地址</span>
        <input className="input" value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="off" inputMode="url" spellCheck={false} />
        <span className="ov-field-hint">{local ? 'Link 跑在另一台电脑上时，改成那台电脑能访问的地址（HTTPS，或已经接通的 SSH 本地转发）。' : '一般不用改。'}</span>
      </label>
      {!hub || !start || !service ? (
        <p role="alert" className="mydev-error">Hub 地址要是 https://…，或本机的 http://127.0.0.1:端口。</p>
      ) : (
        <ol className="mydev-steps">
          <li>
            <h4>下载 Link</h4>
            <a className="btn btn-sm" href={LINK_DOWNLOAD} download="meshonal-link.mjs">
              <Download aria-hidden /> 下载 Link 文件
            </a>
            <CopyRow label="下载命令" value={linkDownloadCommand(hub)} />
          </li>
          <li>
            <h4>在要让 Agent 干活的目录里启动</h4>
            <p className="faint">
              目录不必是 Git 仓库。想多给几个目录，就在命令后面加 <code>--dir ~/notes</code>（可以加多个）；对话时再选在哪个目录里做。
            </p>
            <CopyRow label="启动命令" value={start} />
          </li>
          <li>
            <h4>终端提示时粘贴配对码</h4>
            <CopyRow label="一次性配对码" value={pairing.code} secret />
            <p className="faint">
              有效到 {new Date(pairing.expiresAt).toLocaleString()}。连上之后这里会自动变成「已连上」。
            </p>
          </li>
          <li>
            <h4>（可选）开机自动连上</h4>
            <CopyRow label="安装后台服务命令" value={service} />
          </li>
        </ol>
      )}
      <button type="button" className="btn btn-sm" onClick={onDone}>
        回到设备列表
      </button>
    </div>
  )
}

function AddDevice({ onCancel, onCreated }: { onCancel: () => void; onCreated: (p: UserDevicePairing) => void }) {
  const ds = useSource()
  const [name, setName] = useState('')
  const [platform, setPlatform] = useState<'mac' | 'linux'>(() => (/Mac/i.test(navigator.platform) ? 'mac' : 'linux'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      onCreated(await ds.createMyDevice!({ displayName: name.trim(), platform }))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="mydev-add" onSubmit={(e) => void submit(e)}>
      <label className="ov-field">
        <span className="ov-field-label">电脑的名字</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="比如 MacBook Pro、公司 Devbox" data-autofocus required />
      </label>
      <div className="ov-field">
        <span className="ov-field-label">系统</span>
        <Segmented value={platform} onChange={setPlatform} ariaLabel="系统" options={[{ value: 'mac', label: 'Mac' }, { value: 'linux', label: 'Linux' }]} />
      </div>
      {error && <p role="alert" className="mydev-error">{error}</p>}
      <div className="mydev-add-foot">
        <button type="button" className="btn btn-sm" onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!name.trim() || busy}>
          生成配对码
        </button>
      </div>
    </form>
  )
}

function DeviceCard({ device, onPair, onChanged, onTalk }: { device: UserDevice; onPair: (p: UserDevicePairing) => void; onChanged: () => void; onTalk: (harness: string) => void }) {
  const ds = useSource()
  const more = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState(false)
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(device.displayName)
  const [confirm, setConfirm] = useState<'remove' | 'pair'>()
  const [busy, setBusy] = useState(false)
  useEffect(() => setName(device.displayName), [device.displayName])
  const run = async (fn: () => Promise<void>, failed: string) => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toast(failed, { tone: 'failed', body: (e as Error).message })
    } finally {
      setBusy(false)
      setConfirm(undefined)
    }
  }
  const rename = () => {
    setEditing(false)
    const next = name.trim()
    if (!next || next === device.displayName) return setName(device.displayName)
    void run(async () => {
      await ds.renameMyDevice!(device.id, { displayName: next, platform: device.platform })
      onChanged()
    }, '没改成')
  }
  const pair = () => void run(async () => onPair(await ds.pairMyDevice!(device.id)), '没生成配对码')
  const remove = () =>
    void run(async () => {
      await ds.removeMyDevice!(device.id)
      toast(`已移除 ${device.displayName}`)
      onChanged()
    }, '没移除成')
  const items: MenuItem[] = [
    { id: 'rename', label: '改名', icon: Pencil, onSelect: () => setEditing(true) },
    { id: 'pair', label: '重新配对', icon: RefreshCw, onSelect: () => (device.status === 'pending' ? pair() : setConfirm('pair')) },
    { id: 'remove', label: '移除', icon: Trash2, danger: true, separator: true, onSelect: () => setConfirm('remove') },
  ]
  const agents = deviceAgents(device)
  const seen = device.status === 'offline' && device.lastSeenAt ? ` · ${fmtRelative(device.lastSeenAt)}在线` : ''
  return (
    <li className="mydev card">
      <div className="mydev-head">
        <StatusDot tone={statusTone(device)} pulse={!!device.activeCount} />
        {editing ? (
          <input
            className="input input-sm mydev-rename"
            value={name}
            autoFocus
            maxLength={64}
            aria-label="设备名字"
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') rename()
              if (e.key === 'Escape') (setName(device.displayName), setEditing(false))
            }}
          />
        ) : (
          <strong className="mydev-name truncate">{device.displayName}</strong>
        )}
        <span className="faint mydev-meta">
          {PLATFORM_LABEL[device.platform]} · {deviceStatusText(device)}
          {seen}
          {device.linkVersion && ` · Link ${device.linkVersion}`}
        </span>
        <button ref={more} type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`${device.displayName} 的操作`} aria-haspopup="menu" aria-expanded={menu} disabled={busy} onClick={() => setMenu(true)}>
          <MoreHorizontal />
        </button>
        <Menu open={menu} onClose={() => setMenu(false)} anchor={more} items={items} placement="bottom-end" ariaLabel="设备操作" minWidth={160} />
      </div>
      {device.status === 'pending' ? (
        <p className="faint mydev-note">
          还没配对完成。配对码过期了就
          <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={pair}>
            重新生成
          </button>
        </p>
      ) : agents.length ? (
        <div className="mydev-agents" aria-label="设备上的 Agent">
          {agents.map((a) => {
            const state = agentState(device, a)
            return (
              <button key={a.harness} type="button" className="ui-chip clickable pressable mydev-agent" disabled={!state.ok} title={state.ok ? `和 ${agentName(a.harness, a)} 开个新对话` : state.note} onClick={() => onTalk(a.harness)}>
                <AgentIcon harness={a.harness} size={12} />
                {agentName(a.harness, a)}
                {state.note && <span className="faint">{state.note}</span>}
              </button>
            )
          })}
        </div>
      ) : (
        <p className="faint mydev-note">设备上线后会列出上面装了哪些 Agent。</p>
      )}
      {(device.dirs ?? []).length > 0 && (
        <ul className="mydev-dirs" aria-label="可用的目录">
          {device.dirs!.map((d) => (
            <li key={d.id} className="mono truncate" title={d.git ? `${d.label}（Git 仓库）` : d.label}>
              {d.git ? <FolderGit2 aria-hidden /> : <Folder aria-hidden />}
              {d.label}
            </li>
          ))}
        </ul>
      )}
      <Dialog
        open={confirm === 'remove'}
        onClose={() => setConfirm(undefined)}
        title={`移除 ${device.displayName}？`}
        description="这台电脑上的 Link 会断开，正在跑的对话会停下。和它的会话记录保留。"
        tone="danger"
        size="sm"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={remove}>
              移除
            </button>
          </>
        }
      />
      <Dialog
        open={confirm === 'pair'}
        onClose={() => setConfirm(undefined)}
        title={`重新配对 ${device.displayName}？`}
        description="会生成新的配对码；这台电脑上现在的 Link 连接随即失效，要用新配对码重新连上。"
        size="sm"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={pair}>
              重新配对
            </button>
          </>
        }
      />
    </li>
  )
}

/**
 * 我的设备（docs/design/46 §5）：按账号登记，自己用不需要哪个空间批准。添加 → 配对步骤；每台可改名、重新配对、移除，
 * 点上面的 Agent 直接开新对话。
 */
export function MyDevicesDrawer({ open, onClose, devices, adding: addingFromUrl }: { open: boolean; onClose: () => void; devices: AsyncState<UserDevice[] | null>; adding?: boolean }) {
  const [adding, setAdding] = useState(false)
  const [pairing, setPairing] = useState<UserDevicePairing>()
  const [mobilePairOpen, setMobilePairOpen] = useState(false)
  useEffect(() => {
    if (!open) {
      setAdding(false)
      setPairing(undefined)
    } else if (addingFromUrl) setAdding(true)
  }, [open, addingFromUrl])
  const list = devices.data ?? []
  // 配对页跟着设备列表走：设备连上以后自动变成「已连上」；等的时候 3 秒拉一次，不等侧栏的 20 秒
  const paired = pairing && (list.find((d) => d.id === pairing.device.id) ?? pairing.device)
  const waiting = open && !!paired && paired.status !== 'online'
  const reload = useRef(devices.reload)
  reload.current = devices.reload
  useEffect(() => {
    if (!waiting) return
    const t = setInterval(() => reload.current(), 3000)
    return () => clearInterval(t)
  }, [waiting])
  const body = pairing && paired ? (
    <AccountPairing pairing={pairing} device={paired} onDone={() => setPairing(undefined)} onTalk={(h) => talkTo(paired.id, h)} />
  ) : adding && devices.data !== null ? (
    <AddDevice
      onCancel={() => {
        setAdding(false)
        setQuery({ pair: undefined })
      }}
      onCreated={(p) => {
        setAdding(false)
        setPairing(p)
        // 刷新页面时回到设备列表，不再弹出添加表单
        setQuery({ pair: undefined })
        invalidate()
      }}
    />
  ) : devices.error && !devices.data ? (
    <ErrorState error={devices.error} onRetry={devices.reload} compact />
  ) : devices.data === undefined ? (
    <SkeletonRows rows={3} />
  ) : devices.data === null ? (
    <EmptyState compact title="这个 Hub 还不支持账号设备" body="Hub 升级之后，就能把自己的电脑配对到账号下。" />
  ) : !list.length ? (
    <EmptyState
      compact
      title="还没有设备"
      body="把自己的电脑配对一次，就能在管家里直接和上面的 Claude Code、Codex 对话，不需要哪个空间批准。"
      action={
        <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
          <Plus aria-hidden /> 添加电脑
        </button>
      }
    />
  ) : (
    <ul className="mydev-list">
      {list.map((d) => (
        <DeviceCard key={d.id} device={d} onPair={setPairing} onChanged={invalidate} onTalk={(h) => talkTo(d.id, h)} />
      ))}
    </ul>
  )
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={paired ? `配对 ${paired.displayName}` : adding && devices.data !== null ? '添加电脑' : '我的设备'}
      description="登记在你的账号下，只有你能用；Agent 用的是那台电脑上你自己登录的账号和订阅。"
      width={560}
      headerActions={
        !paired && !adding ? (
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setMobilePairOpen(true)}>
              <Smartphone aria-hidden /> 配对手机
            </button>
            {!!devices.data?.length && (
              <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}>
                <Plus aria-hidden /> 添加电脑
              </button>
            )}
          </div>
        ) : undefined
      }
    >
      <div className="mydev-body">{body}</div>
      <MobilePairDialog open={mobilePairOpen} onClose={() => setMobilePairOpen(false)} />
    </Drawer>
  )
}
