import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, Download, KeyRound, LoaderCircle } from 'lucide-react'
import { useSource } from '../../api'
import type { AgentInstallJob, AgentSetupInfo, AgentSetupView } from '../../api/agent-setup'
import { ReasonDialog, toast } from '../../components/ui'

/**
 * 设置页里 agent 的安装与登录（docs/design/42）：没装的一键装到 Hub 这台电脑上，装了没登录的给登录命令和填 Key 的入口。
 * 演示数据源没有这些接口时整块不出现，列表照旧。
 */
export function useAgentSetup(onInstalled: () => void) {
  const ds = useSource()
  const [view, setView] = useState<AgentSetupView>()
  const [jobs, setJobs] = useState<Record<string, AgentInstallJob>>({})
  const installed = useRef(onInstalled)
  installed.current = onInstalled

  const reload = useCallback(async () => {
    if (!ds.agentSetup) return
    try {
      const next = await ds.agentSetup()
      setView(next)
      setJobs((current) => ({ ...Object.fromEntries(next.agents.flatMap((a) => (a.job ? [[a.harness, a.job]] : []))), ...current }))
    } catch {
      /* 读不到就不给安装入口，列表本身照常显示 */
    }
  }, [ds])
  useEffect(() => {
    void reload()
  }, [reload])

  // 装着的每 1.5 秒拉一次日志；装完刷新列表和目录
  const running = Object.values(jobs).filter((job) => job.status === 'running')
  useEffect(() => {
    if (!running.length || !ds.agentInstallJob) return
    const timer = setInterval(async () => {
      for (const job of running) {
        const next = await ds.agentInstallJob!(job.id).catch(() => undefined)
        if (!next) continue
        setJobs((current) => ({ ...current, [next.harness]: next }))
        if (next.status === 'running') continue
        if (next.status === 'succeeded') toast(`${next.harness} 已安装`, { body: `${next.version ?? ''} · 登录或填 Key 后就能用` })
        else toast(`${next.harness} 安装失败`, { body: next.error })
        installed.current()
        void reload()
      }
    }, 1500)
    return () => clearInterval(timer)
  }, [running.map((job) => job.id).join(','), ds, reload])

  const install = async (harness: string, reason: string) => {
    const job = await ds.installAgent!(harness, reason)
    setJobs((current) => ({ ...current, [harness]: job }))
  }
  const byHarness = new Map(view?.agents.map((agent) => [agent.harness, { ...agent, job: jobs[agent.harness] ?? agent.job }]))
  return { view, byHarness, install, reload, supported: Boolean(ds.agentSetup) }
}

/** 行内操作：没装给「安装」、没登录给「待登录」（放在状态格里），已就绪的只留一个钥匙图标。 */
export function AgentSetupActions({ info, machine, onInstall, onChanged }: { info: AgentSetupInfo; machine: string; onInstall: (reason: string) => Promise<void>; onChanged: () => void }) {
  const [installing, setInstalling] = useState(false)
  const [login, setLogin] = useState(false)
  const busy = info.job?.status === 'running'
  const canLogin = info.state !== 'missing' && !busy && (info.login || info.keys.length > 0)
  return (
    <>
      {(info.state === 'missing' || busy) && info.install && (
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => setInstalling(true)} title={`在 ${machine} 上运行：${info.install.command}`}>
          {busy ? <LoaderCircle aria-hidden className="spin" /> : <Download aria-hidden />}
          {busy ? '安装中' : '安装'}
        </button>
      )}
      {info.state === 'missing' && !busy && !info.install && <span className="faint" title={info.manual}>需手动安装</span>}
      {canLogin && (info.state === 'needs_login' || info.state === 'auth_unknown') && (
        <button type="button" className="btn btn-sm" onClick={() => setLogin(true)} title={info.reason}>
          <KeyRound aria-hidden /> {info.state === 'auth_unknown' ? '登录未确认' : '待登录'}
        </button>
      )}
      {canLogin && info.state !== 'needs_login' && info.state !== 'auth_unknown' && (
        <button type="button" className="btn btn-sm btn-ghost btn-icon" aria-label={`${info.displayName} 的账号与 Key`} title="账号与 Key" onClick={() => setLogin(true)}>
          <KeyRound aria-hidden />
        </button>
      )}
      {info.install && (
        <ReasonDialog
          open={installing}
          onClose={() => setInstalling(false)}
          title={`在 ${machine} 上安装 ${info.displayName}`}
          description={info.install.kind === 'npm' ? '装进 Meshonal 自己的目录，不改全局 npm，也不需要管理员权限。' : '会下载厂商官方安装脚本并在这台电脑上执行。'}
          confirmLabel="安装"
          onSubmit={onInstall}
        >
          <CopyLine label="将执行" value={info.install.command} />
        </ReasonDialog>
      )}
      <LoginDialog info={info} machine={machine} open={login} onClose={() => setLogin(false)} onChanged={onChanged} />
    </>
  )
}

/** 安装进度：最后几行日志；失败时留着原因。 */
export function InstallProgress({ job }: { job: AgentInstallJob }) {
  const tail = job.log.slice(-4)
  return (
    <div className={`ax-progress is-${job.status}`} role="status">
      <b>{job.status === 'running' ? '安装中…' : job.status === 'succeeded' ? `已安装 ${job.version ?? ''}` : `安装失败：${job.error ?? ''}`}</b>
      {tail.length > 0 && <pre className="ax-log mono">{tail.join('\n')}</pre>}
    </div>
  )
}

function LoginDialog({ info, machine, open, onClose, onChanged }: { info: AgentSetupInfo; machine: string; open: boolean; onClose: () => void; onChanged: () => void }) {
  const ds = useSource()
  const [values, setValues] = useState<Record<string, string>>({})
  useEffect(() => {
    if (open) setValues({})
  }, [open])
  const filled = Object.entries(values).filter(([, value]) => value.trim())
  return (
    <ReasonDialog
      open={open}
      onClose={onClose}
      title={`${info.displayName} 的账号`}
      description={info.reason ? `现在的状态：${info.reason}` : `登录在 ${machine} 上完成；填的 Key 只存在这台电脑的本机密钥库里，只给 ${info.displayName} 用。`}
      confirmLabel={filled.length ? '保存 Key' : '我已登录，重新检测'}
      onSubmit={async (reason) => {
        for (const [env, value] of filled) await ds.setAgentKey!(info.harness, env, value.trim(), reason)
        // 没填 Key 就是在终端里登录过了：强制重新探测一次（和「测试」同一个接口），否则会读到缓存的旧状态
        if (!filled.length) await ds.testRuntime({ target: { kind: 'harness', id: info.harness } }).catch(() => undefined)
        toast(filled.length ? `已保存 ${info.displayName} 的 Key` : `已重新检测 ${info.displayName}`)
        onChanged()
      }}
    >
      {info.login && (
        <div className="ax-login">
          <CopyLine label={`在 ${machine} 的终端里运行`} value={info.login.command} />
          <span className="faint">{info.login.hint}</span>
        </div>
      )}
      {info.keys.map((key) => (
        <label key={key.env} className="ov-field">
          <span className="ov-field-label">
            {key.label} <span className="mono faint">{key.env}</span> {key.present && <span className="chip">已填</span>}
          </span>
          <input
            className="input mono"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={key.present ? '已填过；再填会覆盖' : '粘贴 Key'}
            value={values[key.env] ?? ''}
            onChange={(e) => setValues((current) => ({ ...current, [key.env]: e.target.value }))}
          />
        </label>
      ))}
    </ReasonDialog>
  )
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="ax-copy">
      <span className="ov-field-label">{label}</span>
      <div className="ax-copy-row">
        <code className="mono">{value}</code>
        <button
          type="button"
          className="btn btn-sm btn-ghost btn-icon"
          aria-label={`复制：${value}`}
          onClick={async () => {
            await navigator.clipboard?.writeText(value).then(() => setCopied(true), () => setCopied(false))
          }}
        >
          <Copy aria-hidden />
        </button>
      </div>
      {copied && <span className="faint" role="status">已复制</span>}
    </div>
  )
}
