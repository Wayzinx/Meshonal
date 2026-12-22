import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, Copy, Download } from 'lucide-react'
import type { ComputerDetails, DeviceLink, DeviceSshRequest, LinkHarnessId, SpaceDevice } from '../../api/devices.js'
import { Dialog } from '../../components/ui/dialog.js'
import {
  LINK_DOWNLOAD,
  LINK_HARNESS_LABELS,
  LINK_HARNESS_OPTIONS,
  linkCommand,
  linkDownloadCommand,
  linkHub,
  linkInstallServiceCommand,
  loopbackHub,
  parseTagsInput,
  PLATFORM_LABEL,
  SSH_STATE_LABELS,
  SSH_TARGET,
} from './model.js'
import { SelectMenu } from '../../components/ui/select-menu.js'

export type Pairing = DeviceLink & Pick<ComputerDetails, 'displayName' | 'platform'> & { hub: string; spaceId: string; personal?: boolean }

export function DeviceTime({ value }: { value: string }) {
  const date = new Date(value)
  return <time dateTime={value}>{Number.isFinite(date.getTime()) ? date.toLocaleString() : '时间未知'}</time>
}

function CopyValue({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [feedback, setFeedback] = useState('')
  const text = useRef<HTMLElement>(null)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setFeedback(`${label}已复制。`)
    } catch {
      if (!text.current) return
      const range = document.createRange()
      range.selectNodeContents(text.current)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      setFeedback(`无法自动复制，请手动复制${label}。`)
    }
  }
  return (
    <div className="device-copy">
      <div className="device-copy-label"><strong>{label}</strong><button type="button" className="btn btn-sm" onClick={() => void copy()}><Copy aria-hidden /> 复制{label}</button></div>
      <code className="device-copy-value" ref={text} data-private={secret || undefined}>{value}</code>
      <span className="device-copy-feedback" role="status">{feedback}</span>
    </div>
  )
}

export function InstallLink({ pairing }: { pairing: Pairing }) {
  const { hub, platform, spaceId, nodeId, harness, tags, code, expiresAt, personal } = pairing
  const local = loopbackHub(hub)
  const [remote, setRemote] = useState(true)
  const [address, setAddress] = useState(local ? '' : hub)
  const target = remote ? linkHub(address) : linkHub(hub)
  const mustSetAddress = remote && !target
  const agentHint = personal ? '确认已在这台设备登录你批准使用的 Agent' : harness === 'auto'
    ? '并安装、登录你要调度的任意 Agent（Claude Code、Codex、Pi、Antigravity 等，Link 启动时自动探测）'
    : `并安装、登录 ${LINK_HARNESS_LABELS[harness] ?? harness}`
  const editAddress = <label className="ov-field device-hub-field">
    <span className="ov-field-label">目标电脑可访问的 Hub 地址</span>
    <input className="input" value={address} onChange={e => setAddress(e.target.value)} autoComplete="off" inputMode="url" placeholder="https://hub.example.com" spellCheck={false} />
    <span className="ov-field-hint">填写此 Hub 的 HTTPS 地址，或已在目标电脑上接通的 SSH 本地转发地址。</span>
  </label>
  return <div className="device-pairing">
    {local && <fieldset className="device-location">
      <legend>Link 将在哪里运行？</legend>
      <label><input type="radio" checked={!remote} onChange={() => setRemote(false)} /> Hub 本机</label>
      <label><input type="radio" checked={remote} onChange={() => setRemote(true)} /> 另一台电脑</label>
      <p>在另一台电脑上，localhost 指向那台电脑自身。</p>
    </fieldset>}
    {remote && (local || !linkHub(hub) ? editAddress : <details className="device-hub-options"><summary>更改 Hub 地址</summary>{editAddress}</details>)}
    {target && !mustSetAddress && <>
      <div className="device-install">
        <h3>下载 Meshonal Link</h3>
        <p>在目标{platform === 'mac' ? ' Mac' : ' Linux 电脑'}上准备 Node.js 20.12 或更高版本，{agentHint}。</p>
        <a className="btn btn-sm" href={LINK_DOWNLOAD} download="meshonal-link.mjs"><Download aria-hidden /> 下载 Link 文件</a>
        {remote && local && <p>先在目标电脑执行下方的 curl 下载命令，成功后再启动 Link。</p>}
        <details open={platform === 'linux' || (remote && local)}><summary>在目标电脑用终端下载</summary><CopyValue label="下载命令" value={linkDownloadCommand(target)} /></details>
      </div>
      <div className="device-install">
        <h3>从项目目录启动 Link</h3>
        <p>将文件存入目标电脑的 <code>~/Downloads</code>，在专用于此空间的项目目录打开终端并运行（可追加 <code>--concurrency 3</code>、<code>--worktree</code> 或 <code>--agent id=acp:cmd</code>）：</p>
        <CopyValue label="启动命令" value={linkCommand(target, spaceId, nodeId, { harness, tags })} />
      </div>
      <div className="device-install">
        <h3>在终端提示时粘贴配对码</h3>
        <CopyValue label="一次性配对码" value={code} secret />
        <p>有效至 <DeviceTime value={expiresAt} />。完成后请保持 Link 运行。</p>
        <details>
          <summary>首次配对后设为后台常驻服务（{platform === 'mac' ? 'Mac launchd' : 'Linux systemd --user'}）</summary>
          <p>类似 <code>persona-link install</code>，完成上方首次配对后在项目目录运行一次，开机自动后台重连：</p>
          <CopyValue label="安装后台服务命令" value={linkInstallServiceCommand(target, spaceId, nodeId, { harness, tags })} />
        </details>
      </div>
    </>}
    {mustSetAddress && <p role="status">确认目标电脑访问地址后，即可查看下载与配对步骤。</p>}
  </div>
}

export function ConnectDialog({ open, pairing, connected, sshResult, expired, error, busy, onClose, onLink, onSsh }: {
  open: boolean; pairing?: Pairing; connected?: SpaceDevice; sshResult?: SpaceDevice; expired: boolean; error?: string; busy: boolean
  onClose: () => void; onLink: (computer: ComputerDetails) => void; onSsh?: (request: DeviceSshRequest) => void
}) {
  const [mode, setMode] = useState<'ssh' | 'link'>(onSsh ? 'ssh' : 'link')
  const [platform, setPlatform] = useState<ComputerDetails['platform']>('linux')
  const [name, setName] = useState('')
  const [harness, setHarness] = useState<LinkHarnessId>('auto')
  const [tagsRaw, setTagsRaw] = useState('')
  const [sshTarget, setSshTarget] = useState('')
  const [sshPort, setSshPort] = useState('')
  const [projectDir, setProjectDir] = useState('')
  const [concurrency, setConcurrency] = useState('2')
  const [worktree, setWorktree] = useState(true)

  useEffect(() => {
    if (!open) {
      setMode(onSsh ? 'ssh' : 'link')
      setName('')
      setPlatform(onSsh ? 'linux' : 'mac')
      setHarness('auto')
      setTagsRaw('')
      setSshTarget('')
      setSshPort('')
      setProjectDir('')
      setConcurrency('2')
      setWorktree(true)
    }
  }, [open, onSsh])

  const formId = useId()
  const result = useRef<HTMLHeadingElement>(null)
  const nameValid = !!name.trim() && !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name)
  const parsedTags = parseTagsInput(tagsRaw)
  const trimmedTarget = sshTarget.trim()
  const sshTargetValid = !!trimmedTarget && !trimmedTarget.startsWith('-') && SSH_TARGET.test(trimmedTarget)
  const trimmedPort = sshPort.trim()
  const parsedPort = trimmedPort === '' ? undefined : (/^\d+$/.test(trimmedPort) ? Number(trimmedPort) : NaN)
  const sshPortValid = parsedPort === undefined || (Number.isSafeInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535)
  const trimmedDir = projectDir.trim()
  const projectDirValid = (trimmedDir.startsWith('/') || trimmedDir.startsWith('~/')) && trimmedDir !== '/' && trimmedDir !== '~/' && !/[\p{Cc}\u2028\u2029]/u.test(trimmedDir)
  const parsedConcurrency = /^\d+$/.test(concurrency.trim()) ? Number(concurrency.trim()) : NaN
  const concurrencyValid = Number.isSafeInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= 16

  const valid = nameValid && !parsedTags.invalid && (mode === 'link' || (sshTargetValid && sshPortValid && projectDirValid && concurrencyValid))

  useEffect(() => { if (pairing || expired || connected || sshResult) result.current?.focus() }, [pairing, expired, connected?.nodeId, sshResult?.nodeId])
  const first = !pairing && !connected && !expired && !sshResult
  let content: ReactNode
  if (!open) content = null
  else if (connected) content = <div className="device-pairing" role="status">
    <h3 ref={result} tabIndex={-1}><CheckCircle2 aria-hidden /> {connected.displayName ?? connected.nodeId} 已上线</h3>
    <p>{connected.status === 'online'
      ? `${connected.agents?.filter(a => a.available).length ? `已发现 ${connected.agents.filter(a => a.available).length} 个可用 Agent` : (LINK_HARNESS_LABELS[connected.harness] ?? connected.harness)}，空间成员和总管现在可以调度这台电脑。`
      : '正在等待 Link 上线。上线后，空间成员和总管即可把任务交给这台电脑。'}</p>
  </div>
  else if (sshResult) content = <div className="device-pairing" role="status">
    <h3 ref={result} tabIndex={-1}>
      {sshResult.sshState === 'error' ? `SSH 连接「${sshResult.displayName ?? sshResult.nodeId}」失败` : `正在通过 SSH 接入「${sshResult.displayName ?? sshResult.nodeId}」`}
    </h3>
    <p>
      目标：<code>{sshResult.ssh?.target}</code> · 目录：<code>{sshResult.ssh?.projectDir}</code>
      {sshResult.sshState ? <> · 状态：{SSH_STATE_LABELS[sshResult.sshState]}</> : null}
    </p>
    {sshResult.sshError
      ? <p className="device-error" role="alert">{sshResult.sshError}</p>
      : <p>Hub 已建立加密隧道并正在远端自动拉起零依赖 Link（约 2–5 秒上线）。关闭弹窗后可在设备列表看到探测到的 Agent。</p>}
  </div>
  else if (pairing) content = <>
    <h3 className="device-pair-title" ref={result} tabIndex={-1}>连接「{pairing.displayName}」</h3>
    <InstallLink pairing={pairing} />
  </>
  else if (expired) content = <div className="device-pairing">
    <h3 ref={result} tabIndex={-1}>配对码已过期</h3>
    <p>关闭弹窗，重新添加电脑即可领取新配对码。</p>
  </div>
  else content = <form className="device-form" id={formId} onSubmit={event => {
    event.preventDefault()
    if (!valid || busy) return
    if (mode === 'ssh' && onSsh) {
      onSsh({
        displayName: name.trim(),
        platform,
        harness,
        ...(parsedTags.tags.length ? { tags: parsedTags.tags } : {}),
        ssh: {
          target: trimmedTarget,
          ...(parsedPort !== undefined ? { port: parsedPort } : {}),
          projectDir: trimmedDir,
          concurrency: parsedConcurrency,
          worktree,
        },
      })
      return
    }
    onLink({ displayName: name.trim(), platform, harness, ...(parsedTags.tags.length ? { tags: parsedTags.tags } : {}) })
  }}>
    {onSsh && <fieldset className="device-platforms" disabled={busy}>
      <legend className="ov-field-label">接入方式</legend>
      <div className="device-mode-list">
        <label>
          <input type="radio" name={formId + '-mode'} value="ssh" checked={mode === 'ssh'} onChange={() => { setMode('ssh'); setPlatform('linux') }} />
          <span>SSH 一键直连（云机 / Devbox）</span>
        </label>
        <label>
          <input type="radio" name={formId + '-mode'} value="link" checked={mode === 'link'} onChange={() => { setMode('link'); setPlatform('mac') }} />
          <span>Link 配对码（NAT 后电脑）</span>
        </label>
      </div>
      <p className="ov-field-hint">
        {mode === 'ssh'
          ? 'Hub 通过已有的 SSH 连接启动 Link，发现远端电脑上的 Agent，沿用远端账号的登录态。'
          : '在目标电脑上启动 Link 并完成配对。Link 会报告那台电脑上的 Agent，无需在空间里重填厂商密钥。'}
      </p>
    </fieldset>}
    <fieldset className="device-platforms" disabled={busy}>
      <legend className="ov-field-label">这台电脑的系统</legend>
      <div className="device-platform-list">{(['mac', 'linux', 'windows'] as const).map(os =>
        <label key={os}>
          <input type="radio" name={formId + '-platform'} value={os} checked={platform === os} onChange={() => { if (os !== 'windows') setPlatform(os) }} disabled={os === 'windows'} />
          <span>{os === 'windows' ? 'Windows' : PLATFORM_LABEL[os]}</span>
        </label>)}</div>
      <p className="ov-field-hint">Windows 原生 Link 暂未提供。</p>
    </fieldset>
    <label className="ov-field">
      <span className="ov-field-label">电脑名称</span>
      <input data-autofocus className="input" type="text" maxLength={64} required value={name} onChange={e => setName(e.target.value)} disabled={busy}
        autoComplete="off" placeholder={mode === 'ssh' ? '比如：devbox-01 / 云构建机' : platform === 'mac' ? '比如：我的 MacBook / Mac Studio' : '比如：团队云开发服务器'} />
      <span className="ov-field-hint">空间成员和总管会看到这个名字，可以使用中文。</span>
    </label>
    {mode === 'ssh' && <>
      <div className="device-ssh-row">
        <label className="ov-field">
          <span className="ov-field-label">SSH 目标地址</span>
          <input className="input" type="text" required value={sshTarget} onChange={e => setSshTarget(e.target.value)} disabled={busy}
            autoComplete="off" spellCheck={false} placeholder="dev@10.0.0.10 或 ssh 别名" />
          <span className="ov-field-hint">{sshTarget && !sshTargetValid ? '不能以 - 开头或含空格' : '支持 user@host 或 ~/.ssh/config 中的 Host 别名。'}</span>
        </label>
        <label className="ov-field">
          <span className="ov-field-label">端口（可选）</span>
          <input className="input" type="text" inputMode="numeric" value={sshPort} onChange={e => setSshPort(e.target.value)} disabled={busy}
            autoComplete="off" placeholder="22" />
        </label>
      </div>
      <label className="ov-field">
        <span className="ov-field-label">远端项目目录</span>
        <input className="input" type="text" required value={projectDir} onChange={e => setProjectDir(e.target.value)} disabled={busy}
          autoComplete="off" spellCheck={false} placeholder="例如：~/work/demo-app 或 /home/user/project" />
        <span className="ov-field-hint">{projectDir && !projectDirValid ? '请填写绝对路径或 ~/子目录（不能是 / 或 ~/）' : '远端 Agent 工作的代码仓库目录（须已存在且独立于 $HOME）。'}</span>
      </label>
      <div className="device-ssh-row">
        <label className="ov-field">
          <span className="ov-field-label">并发槽位</span>
          <input className="input" type="number" min={1} max={16} value={concurrency} onChange={e => setConcurrency(e.target.value)} disabled={busy} />
        </label>
        <label className="device-check">
          <input type="checkbox" checked={worktree} onChange={e => setWorktree(e.target.checked)} disabled={busy} />
          <span>启用独立 Git Worktree 隔离（推荐）</span>
        </label>
      </div>
    </>}
    <label className="ov-field">
      <span className="ov-field-label">Agent 接入模式</span>
      <SelectMenu ariaLabel="Agent 接入模式" value={harness} disabled={busy} fullWidth onChange={nextValue => setHarness(nextValue as LinkHarnessId)}
        options={LINK_HARNESS_OPTIONS.map(option => ({ value: option.value, label: option.label }))} />
      <span className="ov-field-hint">{LINK_HARNESS_OPTIONS.find(o => o.value === harness)?.hint}</span>
    </label>
    <label className="ov-field">
      <span className="ov-field-label">设备标签（可选）</span>
      <input className="input" type="text" value={tagsRaw} onChange={e => setTagsRaw(e.target.value)} disabled={busy}
        autoComplete="off" placeholder={mode === 'ssh' ? '例如：devbox, linux, cloud' : platform === 'mac' ? '例如：macos, xcode, apple-silicon' : '例如：cloud, gpu, docker'} />
      <span className="ov-field-hint">{parsedTags.invalid ? `标签「${parsedTags.invalid}」仅允许字母、数字、._-` : '用逗号或空格分隔，工作流和总管可按标签路由任务。'}</span>
    </label>
  </form>
  return <Dialog open={open} onClose={onClose} dismissible={false} className="device-dialog" title="添加电脑"
    description={first ? '接入团队公用的机器。自己的电脑在「我的设备」登记一次，用「借出我的设备」借给空间就行，不用在这里再配一遍。' : undefined}
    footer={<><button type="button" className="btn" onClick={onClose}>{first ? '取消' : '关闭'}</button>
      {first && <button className="btn btn-primary" type="submit" form={formId} disabled={busy || !valid} aria-busy={busy}>{mode === 'ssh' ? '一键直连' : '下一步'}</button>}</>}>
    {content}
    {error && <p className="device-error" role="alert">{error}</p>}
  </Dialog>
}
