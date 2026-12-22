import { useEffect, useRef, useState, type FormEvent } from 'react'
import { CheckCircle2, Copy, Download, Folder, FolderGit2, KeyRound, Laptop, MoreHorizontal, Pencil, Plus, RefreshCw, Settings2, Share2, Smartphone, Terminal, Trash2 } from 'lucide-react'
import type { DeviceGrant, UserDevice, UserDeviceHostInfo, UserDevicePairing } from '@meshonal/core'
import { invalidate, useAsync, useSource, type AsyncState } from '../../api'
import { MobilePairDialog } from '../../components/mobile-pair-modal'
import { agentName, agentState, deviceAgents, deviceStatusText } from '../../components/steward/talk'
import { AgentIcon, agentGlyph } from '../../components/steward/talk-picker'
import { useMyDevices } from '../../components/steward/use-my-devices'
import { Dialog, Drawer, EmptyState, ErrorState, Menu, Segmented, SkeletonRows, StatusDot, toast, type MenuItem } from '../../components/ui'
import { fmtRelative } from '../../lib/format'
import { navigate, setQuery } from '../../lib/router'
import { personalSteward, splitSpace } from '../../lib/space'
import { DeviceAgentsPanel } from '../devices/device-agents'
import { LendForm, grantText } from '../devices/lend-form'
import { LINK_DOWNLOAD, PLATFORM_LABEL, SSH_STATE_LABELS, SSH_TARGET, hubAddress, linkCommand, linkDownloadCommand, linkHub, loopbackHub } from '../devices/model'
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

const LOCAL_STATE_LABELS = {
  starting: '等待本机连接就绪',
  connected: '本机直连已就绪',
  reconnecting: '等待本机自动重连',
  error: '本机连接异常',
  stopped: '已停止',
} as const

function parsePathLines(raw: string): string[] {
  return raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

/** 离线 Link 设备的免配对重连指引：不轮换配对码、不作废已有本地凭据。 */
function ReconnectGuide({ device, onDone, onRelink }: { device: UserDevice; onDone: () => void; onRelink: () => void }) {
  const local = loopbackHub(location.origin)
  const [address, setAddress] = useState(() => hubAddress(location.origin))
  const hub = linkHub(address)
  const scope = device.scope
  const start = hub && scope && linkCommand(hub, scope, device.id, { harness: 'auto' })
  const service = hub && scope && `node ~/Downloads/meshonal-link.mjs install-service --hub ${quote(hub)} --space ${quote(scope)} --node ${quote(device.id)} --harness 'auto'`
  return (
    <div className="mydev-pairing">
      <p className="faint">
        <strong>{device.displayName}</strong> 已经配对过，本地（<code>~/.meshonal-link</code>）仍保留着长期凭据。在目标目录直接运行下方命令即可恢复上线，<strong>无需重新配对码</strong>。
      </p>
      <label className="ov-field">
        <span className="ov-field-label">Link 连接的 Hub 地址</span>
        <input className="input" value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="off" inputMode="url" spellCheck={false} />
        <span className="ov-field-hint">{local ? '请保持和首次配对时相同的 Hub 地址（改地址会找不到本地已存凭据）。' : '一般不用改。'}</span>
      </label>
      {!hub || !start || !service ? (
        <p role="alert" className="mydev-error">Hub 地址要是 https://…，或本机的 http://127.0.0.1:端口。</p>
      ) : (
        <ol className="mydev-steps">
          <li>
            <h4>恢复运行 Link（无需配对码）</h4>
            <p className="faint">需要附加额外目录时可在后面加 <code>--dir ~/notes</code>。</p>
            <CopyRow label="重连启动命令" value={start} />
          </li>
          <li>
            <h4>（推荐）设为后台常驻服务，断线与重启自动恢复</h4>
            <p className="faint">运行一次后由系统托管（{device.platform === 'mac' ? 'macOS launchd' : 'Linux systemd --user'}），不必再开着终端窗口。</p>
            <CopyRow label="安装后台服务命令" value={service} />
          </li>
        </ol>
      )}
      <div className="mydev-inline-actions">
        <button type="button" className="btn btn-sm" onClick={onDone}>回到设备列表</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRelink}>凭据丢失了？重新配对</button>
      </div>
    </div>
  )
}

/** 配对步骤：下载 Link → 在要干活的目录启动 → 粘贴配对码；设备连上后这里直接变成「已连上」。 */
function AccountPairing({ pairing, device, relink, onDone, onTalk }: { pairing: UserDevicePairing; device: UserDevice; relink?: boolean; onDone: () => void; onTalk: (harness: string) => void }) {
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
  const start = hub && linkCommand(hub, pairing.scope, device.id, { harness: 'auto', relink })
  const service = hub && `node ~/Downloads/meshonal-link.mjs install-service --hub ${quote(hub)} --space ${quote(pairing.scope)} --node ${quote(device.id)} --harness 'auto'`
  return (
    <div className="mydev-pairing">
      <p className="faint">
        在 {device.displayName}（{PLATFORM_LABEL[device.platform]}）上准备 Node.js 20.12 或更高版本，并登录要用的 Agent（Claude Code、Codex 等）。Hub 不需要你的厂商账号或 API Key。
      </p>
      {relink && (
        <p className="faint">
          重新配对命令已自动带上 <code>--relink</code>，用于覆盖该电脑上旧的失效凭据。
        </p>
      )}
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
              目录不必是 Git 仓库。想多给几个目录，就在命令后面加 <code>--dir ~/notes</code>（可以加多个）；对话时再选在哪个目录里做。配对成功后凭据保存在本地，下次直接运行（去掉 <code>--relink</code>）即可自动连上，无需再填码。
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
            <h4>（推荐）设为后台常驻服务，开机与断线自动恢复</h4>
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

type AddMode = 'local' | 'ssh' | 'link'

function AddDevice({ host, hasLocal, onCancel, onPaired, onConnected }: {
  host?: UserDeviceHostInfo
  hasLocal: boolean
  onCancel: () => void
  onPaired: (p: UserDevicePairing) => void
  onConnected: (device: UserDevice) => void
}) {
  const ds = useSource()
  const canLocal = Boolean(host?.localSupported && !hasLocal && ds.createMyLocalDevice)
  const canSsh = Boolean(host?.sshSupported && ds.createMySshDevice)
  const modeOptions: Array<{ value: AddMode; label: string }> = [
    ...(canLocal ? [{ value: 'local' as const, label: '本机直连' }] : []),
    ...(canSsh ? [{ value: 'ssh' as const, label: 'SSH 直连' }] : []),
    { value: 'link', label: 'Link 配对' },
  ]
  const [mode, setMode] = useState<AddMode>(() => (canLocal ? 'local' : canSsh ? 'ssh' : 'link'))
  const [name, setName] = useState(() => (canLocal ? (host?.hostname ?? '') : ''))
  const [platform, setPlatform] = useState<'mac' | 'linux'>(() => (mode === 'ssh' ? 'linux' : host?.platform ?? (/Mac/i.test(navigator.platform) ? 'mac' : 'linux')))
  const [projectDir, setProjectDir] = useState(() => (canLocal ? (host?.defaultProjectDir ?? '') : ''))
  const [extraDirs, setExtraDirs] = useState('')
  const [sshTarget, setSshTarget] = useState('')
  const [sshPort, setSshPort] = useState('')
  const [concurrency, setConcurrency] = useState('2')
  const [worktree, setWorktree] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const switchMode = (next: AddMode) => {
    setMode(next)
    setError('')
    if (next === 'local') {
      if (!name.trim() && host?.hostname) setName(host.hostname)
      if (!projectDir.trim() && host?.defaultProjectDir) setProjectDir(host.defaultProjectDir)
      if (host?.platform) setPlatform(host.platform)
    } else if (next === 'ssh') {
      setPlatform('linux')
      if (name === host?.hostname) setName('')
      if (projectDir === host?.defaultProjectDir) setProjectDir('')
    } else {
      if (name === host?.hostname) setName('')
    }
  }

  const trimmedDir = projectDir.trim()
  const dirValid = (trimmedDir.startsWith('/') || trimmedDir.startsWith('~/')) && trimmedDir !== '/' && trimmedDir !== '~/'
  const trimmedTarget = sshTarget.trim()
  const sshTargetValid = !!trimmedTarget && !trimmedTarget.startsWith('-') && SSH_TARGET.test(trimmedTarget)
  const trimmedPort = sshPort.trim()
  const parsedPort = trimmedPort === '' ? undefined : (/^\d+$/.test(trimmedPort) ? Number(trimmedPort) : NaN)
  const portValid = parsedPort === undefined || (Number.isSafeInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535)
  const parsedConcurrency = /^\d+$/.test(concurrency.trim()) ? Number(concurrency.trim()) : NaN
  const concurrencyValid = Number.isSafeInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= 16

  const canSubmit = !busy && (
    mode === 'local' ? (dirValid && concurrencyValid)
      : mode === 'ssh' ? (!!name.trim() && sshTargetValid && portValid && dirValid && concurrencyValid)
        : !!name.trim()
  )

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'local') {
        const dirs = parsePathLines(extraDirs)
        const device = await ds.createMyLocalDevice!({
          ...(name.trim() ? { displayName: name.trim() } : {}),
          projectDir: trimmedDir,
          ...(dirs.length ? { dirs } : {}),
          concurrency: parsedConcurrency,
        })
        toast(`已接入本机 ${device.displayName}`, { tone: 'success' })
        onConnected(device)
      } else if (mode === 'ssh') {
        const device = await ds.createMySshDevice!({
          displayName: name.trim(),
          platform,
          ssh: {
            target: trimmedTarget,
            ...(parsedPort !== undefined ? { port: parsedPort } : {}),
            projectDir: trimmedDir,
            concurrency: parsedConcurrency,
            worktree,
          },
        })
        toast(`正在通过 SSH 接入 ${device.displayName}`, { tone: 'success' })
        onConnected(device)
      } else {
        onPaired(await ds.createMyDevice!({ displayName: name.trim(), platform }))
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="mydev-add" onSubmit={(e) => void submit(e)}>
      {modeOptions.length > 1 && (
        <div className="ov-field">
          <span className="ov-field-label">接入方式</span>
          <Segmented value={mode} onChange={switchMode} ariaLabel="接入方式" options={modeOptions} />
          <span className="ov-field-hint">
            {mode === 'local'
              ? 'Hub 就部署在这台电脑上，直接授权工作目录即可上线，无需下载文件或输入配对码，Hub 重启自动恢复。'
              : mode === 'ssh'
                ? '由 Hub 通过本机 SSH（支持 ~/.ssh/config 别名）建立反向隧道并自动拉起 Link，断线与 Hub 重启都会自动恢复。'
                : '适合不在 SSH 直连范围内的其他电脑；配对一次后凭据保存在本地，无需反复配对。'}
          </span>
        </div>
      )}
      <label className="ov-field">
        <span className="ov-field-label">电脑的名字</span>
        <input
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={64}
          placeholder={mode === 'local' ? (host?.hostname || '本机 Mac') : mode === 'ssh' ? '比如 公司 Devbox' : '比如 MacBook Pro'}
          data-autofocus
          required={mode !== 'local'}
        />
      </label>
      {mode !== 'local' && (
        <div className="ov-field">
          <span className="ov-field-label">系统</span>
          <Segmented value={platform} onChange={setPlatform} ariaLabel="系统" options={[{ value: 'mac', label: 'Mac' }, { value: 'linux', label: 'Linux' }]} />
        </div>
      )}
      {mode === 'ssh' && (
        <div className="mydev-row">
          <label className="ov-field">
            <span className="ov-field-label">SSH 目标地址</span>
            <input className="input mono" value={sshTarget} onChange={(e) => setSshTarget(e.target.value)} autoComplete="off" spellCheck={false} placeholder="dev@10.0.0.10 或 ssh 别名" required />
            <span className="ov-field-hint">{sshTarget && !sshTargetValid ? '不能以 - 开头或含空格' : '支持 ~/.ssh/config 的 Host 别名'}</span>
          </label>
          <label className="ov-field mydev-port">
            <span className="ov-field-label">端口（可选）</span>
            <input className="input mono" value={sshPort} onChange={(e) => setSshPort(e.target.value)} inputMode="numeric" placeholder="22" />
          </label>
        </div>
      )}
      {(mode === 'local' || mode === 'ssh') && (
        <>
          <label className="ov-field">
            <span className="ov-field-label">{mode === 'local' ? '主工作目录' : '远端项目目录'}</span>
            <input className="input mono" value={projectDir} onChange={(e) => setProjectDir(e.target.value)} autoComplete="off" spellCheck={false} placeholder={mode === 'local' ? '~/work/my-app' : '~/work/demo-app'} required />
            <span className="ov-field-hint">{projectDir && !dirValid ? '请填写绝对路径或 ~/子目录（不能是 / 或 ~/）' : '必须为已存在的子目录（不能是根目录或 $HOME 本身）。'}</span>
          </label>
          {mode === 'local' && (
            <label className="ov-field">
              <span className="ov-field-label">更多授权目录（可选，每行一个）</span>
              <textarea className="input mono" rows={3} value={extraDirs} onChange={(e) => setExtraDirs(e.target.value)} spellCheck={false} placeholder={'~/work/other-repo\n~/notes'} />
            </label>
          )}
          <div className="mydev-row">
            <label className="ov-field mydev-port">
              <span className="ov-field-label">并发槽位</span>
              <input className="input" type="number" min={1} max={16} value={concurrency} onChange={(e) => setConcurrency(e.target.value)} />
            </label>
            {mode === 'ssh' && (
              <label className="mydev-check">
                <input type="checkbox" checked={worktree} onChange={(e) => setWorktree(e.target.checked)} />
                <span>默认启用独立 Git Worktree 隔离</span>
              </label>
            )}
          </div>
        </>
      )}
      {error && <p role="alert" className="mydev-error">{error}</p>}
      <div className="mydev-add-foot">
        <button type="button" className="btn btn-sm" onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!canSubmit}>
          {mode === 'local' ? '立即接入本机' : mode === 'ssh' ? '一键 SSH 直连' : '生成配对码'}
        </button>
      </div>
    </form>
  )
}

function EditLocalDirs({ device, onCancel, onSaved }: { device: UserDevice; onCancel: () => void; onSaved: () => void }) {
  const ds = useSource()
  const [projectDir, setProjectDir] = useState(device.local?.projectDir ?? '')
  const [extraDirs, setExtraDirs] = useState((device.local?.dirs ?? []).join('\n'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const trimmed = projectDir.trim()
  const valid = (trimmed.startsWith('/') || trimmed.startsWith('~/')) && trimmed !== '/' && trimmed !== '~/'
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError('')
    try {
      const dirs = parsePathLines(extraDirs)
      await ds.updateMyDevice!(device.id, {
        local: {
          projectDir: trimmed,
          ...(dirs.length ? { dirs } : {}),
          ...(device.local?.workspaceRoots?.length ? { workspaceRoots: device.local.workspaceRoots } : {}),
          ...(device.local?.concurrency ? { concurrency: device.local.concurrency } : {}),
        },
      })
      toast('本机工作目录已更新，正在刷新连接', { tone: 'success' })
      onSaved()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="mydev-add" onSubmit={(e) => void submit(e)}>
      <label className="ov-field">
        <span className="ov-field-label">主工作目录</span>
        <input className="input mono" value={projectDir} onChange={(e) => setProjectDir(e.target.value)} spellCheck={false} required />
      </label>
      <label className="ov-field">
        <span className="ov-field-label">更多授权目录（每行一个）</span>
        <textarea className="input mono" rows={4} value={extraDirs} onChange={(e) => setExtraDirs(e.target.value)} spellCheck={false} placeholder={'~/work/other-repo\n~/notes'} />
      </label>
      {error && <p role="alert" className="mydev-error">{error}</p>}
      <div className="mydev-add-foot">
        <button type="button" className="btn btn-sm" onClick={onCancel}>取消</button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={!valid || busy}>保存并应用</button>
      </div>
    </form>
  )
}

function DeviceCard({ device, spaceName, onPair, onReconnectGuide, onEditDirs, onLend, onSetup, onChanged, onTalk }: {
  device: UserDevice
  spaceName: (id: string) => string
  onPair: (p: UserDevicePairing, relink: boolean) => void
  onReconnectGuide: (device: UserDevice) => void
  onEditDirs: (device: UserDevice) => void
  onLend: (device: UserDevice, grant?: DeviceGrant) => void
  onSetup: (device: UserDevice) => void
  onChanged: () => void
  onTalk: (harness: string) => void
}) {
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
  const source = device.source ?? 'link'
  const pair = () => void run(async () => onPair(await ds.pairMyDevice!(device.id), device.status !== 'pending'), '没生成配对码')
  const reconnect = () => void run(async () => {
    const res = await ds.reconnectMyDevice!(device.id)
    if (res.error) toast('重连遇到问题', { tone: 'failed', body: res.error })
    else toast(`正在重连 ${device.displayName}`, { tone: 'success' })
    onChanged()
  }, '重连失败')
  const remove = () =>
    void run(async () => {
      await ds.removeMyDevice!(device.id)
      toast(`已移除 ${device.displayName}`)
      onChanged()
    }, '没移除成')
  const connected = device.status !== 'pending'
  const items: MenuItem[] = [
    ...(connected && ds.lendMyDevice ? [{ id: 'lend', label: '借给空间', icon: Share2, onSelect: () => onLend(device) }] : []),
    ...(connected && ds.myDeviceSetup ? [{ id: 'setup', label: '安装与登录 Agent', icon: KeyRound, onSelect: () => onSetup(device) }] : []),
    ...(source === 'local' && ds.updateMyDevice ? [{ id: 'dirs', label: '管理工作目录', icon: Folder, onSelect: () => onEditDirs(device) }] : []),
    ...((source === 'local' || source === 'ssh') && ds.reconnectMyDevice ? [{ id: 'reconnect', label: '立即重连', icon: RefreshCw, onSelect: reconnect }] : []),
    ...(source === 'link' && device.status !== 'pending' && device.scope ? [{ id: 'reconnect-cmd', label: '重连命令（免配对）', icon: Terminal, onSelect: () => onReconnectGuide(device) }] : []),
    { id: 'rename', label: '改名', icon: Pencil, onSelect: () => setEditing(true) },
    ...(source === 'link' ? [{ id: 'pair', label: '重新配对', icon: RefreshCw, onSelect: () => (device.status === 'pending' ? pair() : setConfirm('pair')) }] : []),
    { id: 'remove', label: '移除', icon: Trash2, danger: true, separator: true, onSelect: () => setConfirm('remove') },
  ]
  const agents = deviceAgents(device)
  const seen = device.status === 'offline' && device.lastSeenAt ? ` · ${fmtRelative(device.lastSeenAt)}在线` : ''
  const sourceTag = source === 'local' ? '本机直连' : source === 'ssh' ? `SSH · ${device.ssh?.target ?? ''}` : 'Link'
  const statusDetail = device.status !== 'online'
    ? (source === 'ssh' && device.sshState ? SSH_STATE_LABELS[device.sshState]
      : source === 'local' && device.localState ? LOCAL_STATE_LABELS[device.localState] : undefined)
    : undefined
  const connError = device.status !== 'online' ? (device.sshError ?? device.localError) : undefined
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
          {sourceTag} · {PLATFORM_LABEL[device.platform]} · {deviceStatusText(device)}
          {seen}
          {device.linkVersion && ` · Link ${device.linkVersion}`}
        </span>
        <button ref={more} type="button" className="btn btn-ghost btn-icon btn-sm" aria-label={`${device.displayName} 的操作`} aria-haspopup="menu" aria-expanded={menu} disabled={busy} onClick={() => setMenu(true)}>
          <MoreHorizontal />
        </button>
        <Menu open={menu} onClose={() => setMenu(false)} anchor={more} items={items} placement="bottom-end" ariaLabel="设备操作" minWidth={180} />
      </div>
      {statusDetail && <p className="faint mydev-note">{statusDetail}</p>}
      {connError && <p className="mydev-error" role="alert">{connError}</p>}
      {device.status === 'offline' && (source === 'local' || source === 'ssh') && ds.reconnectMyDevice && (
        <div className="mydev-inline-actions">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={reconnect}>
            <RefreshCw aria-hidden /> 立即重连
          </button>
          {source === 'local' && ds.updateMyDevice && (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onEditDirs(device)}>
              <Folder aria-hidden /> 检查目录
            </button>
          )}
        </div>
      )}
      {device.status === 'offline' && source === 'link' && device.scope && (
        <div className="mydev-inline-actions">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onReconnectGuide(device)}>
            <Terminal aria-hidden /> 重连命令（免配对）
          </button>
        </div>
      )}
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
            // 没登录的直接带去登录；其余用不了的只说明原因
            const login = !state.ok && device.status === 'online' && a.state === 'needs_login' && !!ds.myDeviceSetup
            return (
              <button key={a.harness} type="button" className="ui-chip clickable pressable mydev-agent" disabled={!state.ok && !login} title={state.ok ? `和 ${agentName(a.harness, a)} 开个新对话` : login ? `登录 ${agentName(a.harness, a)}` : state.note} onClick={() => (login ? onSetup(device) : onTalk(a.harness))}>
                <AgentIcon harness={a.harness} size={12} />
                {agentName(a.harness, a)}
                {state.note && <span className="faint">{state.note}</span>}
              </button>
            )
          })}
        </div>
      ) : (
        <p className="faint mydev-note">{source === 'local' ? '等待本机上报已安装的 Agent，几秒内自动刷新。' : source === 'ssh' ? '等待远端通过 SSH 隧道上报 Agent，几秒内自动刷新。' : '设备上线后会列出上面装了哪些 Agent。'}</p>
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
      {connected && ds.lendMyDevice && (
        <div className="mydev-lent">
          {device.grants?.length ? (
            <ul aria-label="借给了哪些空间">
              {device.grants.map((grant) => {
                const active = device.lentActive?.[grant.spaceId]
                return (
                  <li key={grant.spaceId}>
                    <button type="button" className="mydev-grant pressable" title="改借出范围，或收回" onClick={() => onLend(device, grant)}>
                      <Share2 aria-hidden />
                      <span className="mydev-grant-space truncate">借给 {spaceName(grant.spaceId)}</span>
                      <span className="faint truncate">{grantText(device, grant)}</span>
                      {!!active && <span className="mydev-grant-active num">{active} 个在跑</span>}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <span className="faint">只有你能用</span>
          )}
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => onLend(device)}>
            <Plus aria-hidden /> 借给空间
          </button>
        </div>
      )}
      <Dialog
        open={confirm === 'remove'}
        onClose={() => setConfirm(undefined)}
        title={`移除 ${device.displayName}？`}
        description={`这台电脑上的连接会断开，正在跑的对话会停下${device.grants?.length ? `，${device.grants.map((grant) => spaceName(grant.spaceId)).join('、')} 也不能再用它` : ''}。和它的会话记录保留。`}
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
        description="这会作废现有凭据并生成新配对码。如果只是断线了，建议先点「重连命令（免配对）」直接恢复，不需要重新配对。"
        size="sm"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={pair}>
              作废旧凭据并重新配对
            </button>
          </>
        }
      />
    </li>
  )
}

/**
 * 我的设备（docs/design/46 §5）：按账号登记，自己用不需要哪个空间批准。
 * 支持本机免配对直连、SSH 托管自动重连、以及 Link 配对；每台可改名、重连、移除，点上面的 Agent 直接开新对话。
 */
export function MyDevicesDrawer({ open, onClose, devices, adding: addingFromUrl }: { open: boolean; onClose: () => void; devices: AsyncState<UserDevice[] | null>; adding?: boolean }) {
  const ds = useSource()
  const [host, setHost] = useState<UserDeviceHostInfo>()
  const [adding, setAdding] = useState(false)
  const [pairing, setPairing] = useState<{ data: UserDevicePairing; relink: boolean }>()
  const [reconnecting, setReconnecting] = useState<UserDevice>()
  const [editingDirs, setEditingDirs] = useState<UserDevice>()
  const [lending, setLending] = useState<{ id: string; grant?: DeviceGrant }>()
  const [settingUp, setSettingUp] = useState<string>()
  const [quickBusy, setQuickBusy] = useState(false)
  const [mobilePairOpen, setMobilePairOpen] = useState(false)
  useEffect(() => {
    if (!open) {
      setAdding(false)
      setPairing(undefined)
      setReconnecting(undefined)
      setEditingDirs(undefined)
      setLending(undefined)
      setSettingUp(undefined)
    } else {
      if (addingFromUrl) setAdding(true)
      ds.myDeviceHost?.().then(setHost, () => setHost(undefined))
    }
  }, [open, addingFromUrl, ds])
  const list = devices.data ?? []
  const spaces = useAsync(async (s) => (open ? s.spaces() : undefined), [open])
  const spaceName = (id: string) => spaces.data?.find((space) => space.id === id)?.name ?? id
  // 用列表里最新的那份：登录进度、目录都会随轮询更新
  const lendTarget = lending && list.find((d) => d.id === lending.id)
  const setupTarget = list.find((d) => d.id === settingUp)
  const hasLocal = list.some((d) => d.source === 'local')
  // 配对页或刚连上的本机/SSH 托管设备在探测中时 3 秒拉一次，不等侧栏的 20 秒
  const paired = pairing && (list.find((d) => d.id === pairing.data.device.id) ?? pairing.data.device)
  const waiting = open && (
    (!!paired && paired.status !== 'online')
    || list.some((d) => (d.source === 'local' || d.source === 'ssh') && d.status !== 'online' && d.sshState !== 'error' && d.localState !== 'error')
  )
  const reload = useRef(devices.reload)
  reload.current = devices.reload
  useEffect(() => {
    if (!waiting) return
    const t = setInterval(() => reload.current(), 3000)
    return () => clearInterval(t)
  }, [waiting])

  const quickConnectLocal = async () => {
    if (!ds.createMyLocalDevice || quickBusy) return
    setQuickBusy(true)
    try {
      const device = await ds.createMyLocalDevice({})
      toast(`已接入本机 ${device.displayName}，正在探测 Agent`, { tone: 'success' })
      invalidate()
    } catch (err) {
      toast('接入本机失败', { tone: 'failed', body: (err as Error).message })
    } finally {
      setQuickBusy(false)
    }
  }

  const localBanner = host?.localSupported && !hasLocal && ds.createMyLocalDevice ? (
    <div className="mydev-local-banner card">
      <div className="mydev-local-copy">
        <strong><Laptop aria-hidden /> Hub 本机直连（{host.hostname ?? '本机'}）</strong>
        <span className="faint">Hub 就运行在这台电脑上，一键接入即可直接使用本机已登录的 Agent，无需配对码，重启自动恢复。</span>
      </div>
      <button type="button" className="btn btn-primary btn-sm" disabled={quickBusy} aria-busy={quickBusy || undefined} onClick={() => void quickConnectLocal()}>
        一键接入本机
      </button>
    </div>
  ) : null

  const body = pairing && paired ? (
    <AccountPairing pairing={pairing.data} device={paired} relink={pairing.relink} onDone={() => setPairing(undefined)} onTalk={(h) => talkTo(paired.id, h)} />
  ) : reconnecting ? (
    <ReconnectGuide
      device={reconnecting}
      onDone={() => setReconnecting(undefined)}
      onRelink={() => {
        const target = reconnecting
        setReconnecting(undefined)
        void ds.pairMyDevice?.(target.id).then((p) => { setPairing({ data: p, relink: true }); invalidate() }, (e) => toast('没生成配对码', { tone: 'failed', body: (e as Error).message }))
      }}
    />
  ) : editingDirs ? (
    <EditLocalDirs device={editingDirs} onCancel={() => setEditingDirs(undefined)} onSaved={() => { setEditingDirs(undefined); invalidate() }} />
  ) : lendTarget ? (
    <LendForm device={lendTarget} grant={lending?.grant} onCancel={() => setLending(undefined)} onDone={() => { setLending(undefined); invalidate() }} />
  ) : setupTarget && ds.myDeviceSetup ? (
    <div className="mydev-setup">
      <p className="faint mydev-note">在这台电脑上装一次、登录一次就行：你自己用，和借给哪些空间，都是同一份登录。</p>
      {setupTarget.status !== 'online' && <p className="faint mydev-note">设备上线后才能操作。</p>}
      <DeviceAgentsPanel own canManage source={ds.myDeviceSetup} onChanged={() => reload.current()}
        device={{ nodeId: setupTarget.id, displayName: setupTarget.displayName, status: setupTarget.status, agents: setupTarget.agents, setupTasks: setupTarget.setupTasks }} />
      <div className="mydev-inline-actions">
        <button type="button" className="btn btn-sm" onClick={() => setSettingUp(undefined)}>回到设备列表</button>
      </div>
    </div>
  ) : adding && devices.data !== null ? (
    <AddDevice
      host={host}
      hasLocal={hasLocal}
      onCancel={() => {
        setAdding(false)
        setQuery({ pair: undefined })
      }}
      onPaired={(p) => {
        setAdding(false)
        setPairing({ data: p, relink: false })
        setQuery({ pair: undefined })
        invalidate()
      }}
      onConnected={() => {
        setAdding(false)
        setQuery({ pair: undefined })
        invalidate()
      }}
    />
  ) : devices.error && !devices.data ? (
    <ErrorState error={devices.error} onRetry={devices.reload} compact />
  ) : devices.data === undefined ? (
    <SkeletonRows rows={3} />
  ) : devices.data === null ? (
    <EmptyState compact title="这个 Hub 还不支持账号设备" body="Hub 升级之后，就能把自己的电脑接入到账号下。" />
  ) : !list.length ? (
    <>
      {localBanner}
      <EmptyState
        compact
        title="还没有设备"
        body={host?.canUseHost ? '可以一键接入本机 Mac，或通过 SSH 直连 Devbox，断线和重启都会自动恢复。' : '把自己的电脑配对一次，就能在管家里直接和上面的 Claude Code、Codex 对话；需要时再借给空间。'}
        action={
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden /> 添加电脑
          </button>
        }
      />
    </>
  ) : (
    <>
      {localBanner}
      <ul className="mydev-list">
        {list.map((d) => (
          <DeviceCard
            key={d.id}
            device={d}
            onPair={(p, relink) => setPairing({ data: p, relink })}
            onReconnectGuide={setReconnecting}
            onEditDirs={setEditingDirs}
            spaceName={spaceName}
            onLend={(target, grant) => setLending({ id: target.id, grant })}
            onSetup={(target) => setSettingUp(target.id)}
            onChanged={invalidate}
            onTalk={(h) => talkTo(d.id, h)}
          />
        ))}
      </ul>
    </>
  )
  const subView = Boolean(paired || reconnecting || editingDirs || lendTarget || setupTarget || adding)
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={paired ? `配对 ${paired.displayName}` : reconnecting ? `重连 ${reconnecting.displayName}` : editingDirs ? `${editingDirs.displayName} 的工作目录` : lendTarget ? `${lending?.grant ? '改借出范围' : '借出'}：${lendTarget.displayName}` : setupTarget ? `${setupTarget.displayName} 上的 Agent` : adding && devices.data !== null ? '添加电脑' : '我的设备'}
      description={subView ? undefined : '登记在你的账号下，缺省只有你能用，也可以借给空间。Agent 用的是那台电脑上你自己登录的账号和订阅。'}
      width={560}
      headerActions={
        !subView ? (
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
