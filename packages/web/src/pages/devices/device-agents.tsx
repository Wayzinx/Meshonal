import { useEffect, useState } from 'react'
import { Boxes, Copy, Download, ExternalLink, KeyRound, LoaderCircle, RefreshCw, Terminal } from 'lucide-react'
import type { DeviceAgentCapability } from '@meshonal/core'
import type { DeviceSetupApi, DeviceSetupTaskView, SpaceDevice } from '../../api/devices.js'
import { ReasonDialog, toast } from '../../components/ui.js'
import { LINK_HARNESS_LABELS } from './model.js'
import './devices.css'

/** 空间的共享设备和「我的设备」都用这个面板；自己的设备没有审计，操作时不问原因。 */
type PanelDevice = Pick<SpaceDevice, 'nodeId' | 'displayName' | 'status' | 'agents' | 'setupTasks'>

const STATE_LABEL: Record<NonNullable<DeviceAgentCapability['state']>, string> = {
  ready: '已就绪',
  auth_unknown: '登录未确认',
  needs_login: '待登录',
  installing: '安装中',
  missing: '未安装',
  error: '异常',
}

const TASK_KIND_LABEL: Record<DeviceSetupTaskView['kind'], string> = {
  install: '安装',
  'set-key': '下发密钥',
  'delete-key': '移除密钥',
  login: '远端登录',
  probe: '重新探测',
  'list-models': '查询模型',
}

function CopySnippet({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="ax-copy">
      <span className="ov-field-label">{label}</span>
      <div className="ax-copy-row">
        <code className="mono">{value}</code>
        <button
          type="button"
          className="btn btn-sm btn-ghost btn-icon"
          aria-label={`复制：${label}`}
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

function TaskLogCard({ task }: { task: DeviceSetupTaskView }) {
  const running = task.status === 'queued' || task.status === 'running' || task.status === 'waiting_auth'
  const tail = task.log.slice(-4)
  const label = LINK_HARNESS_LABELS[task.agent] ?? task.agent
  return (
    <div className={`dev-task is-${task.status}`} role="status">
      <div className="dev-task-head">
        <span className="dev-task-title">
          {running && <LoaderCircle aria-hidden className="spin" />}
          <strong>
            {label} · {TASK_KIND_LABEL[task.kind]}
            {task.status === 'queued' ? '（等待设备领取…）'
              : task.status === 'waiting_auth' ? '（等待浏览器授权）'
              : task.status === 'running' ? '进行中…'
              : task.status === 'succeeded' ? (task.version ? `成功 · ${task.version}` : task.models ? `成功 · ${task.models.length} 个模型` : '已完成')
              : `失败：${task.error ?? ''}`}
          </strong>
        </span>
      </div>
      {(task.authUrl || task.deviceCode) && (
        <div className="dev-task-auth">
          {task.authUrl && (
            <div className="dev-task-auth-row">
              <a className="btn btn-sm btn-primary" href={task.authUrl} target="_blank" rel="noreferrer">
                <ExternalLink aria-hidden /> 打开授权页面
              </a>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(task.authUrl!).then(() => toast('已复制授权链接'))
                }}
              >
                <Copy aria-hidden /> 复制链接
              </button>
            </div>
          )}
          {task.deviceCode && (
            <div className="dev-task-code">
              <span className="device-meta">设备验证码</span>
              <code className="mono dev-code-val">{task.deviceCode}</code>
              <button
                type="button"
                className="btn btn-sm btn-ghost btn-icon"
                aria-label="复制设备验证码"
                onClick={() => {
                  void navigator.clipboard?.writeText(task.deviceCode!).then(() => toast('已复制设备验证码'))
                }}
              >
                <Copy aria-hidden />
              </button>
            </div>
          )}
        </div>
      )}
      {tail.length > 0 && <pre className="ax-log mono">{tail.join('\n')}</pre>}
    </div>
  )
}

function RemoteLoginDialog({
  device,
  agent,
  source,
  activeLoginTask,
  own,
  open,
  onClose,
  onTaskStarted,
}: {
  device: PanelDevice
  agent: DeviceAgentCapability
  source: DeviceSetupApi
  own?: boolean
  activeLoginTask?: DeviceSetupTaskView
  open: boolean
  onClose: () => void
  onTaskStarted: (task: DeviceSetupTaskView) => void
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [startingLogin, setStartingLogin] = useState(false)
  const machine = device.displayName ?? device.nodeId
  const name = agent.displayName ?? LINK_HARNESS_LABELS[agent.harness] ?? agent.harness

  useEffect(() => {
    if (open) setValues({})
  }, [open])

  const filled = Object.entries(values).filter(([, value]) => value.trim())
  const keys = agent.keys ?? []
  const loginBusy = activeLoginTask && (activeLoginTask.status === 'queued' || activeLoginTask.status === 'running' || activeLoginTask.status === 'waiting_auth')

  const triggerDeviceLogin = async () => {
    if (!source.loginDeviceAgent || startingLogin) return
    setStartingLogin(true)
    try {
      const task = await source.loginDeviceAgent(device.nodeId, agent.harness, `在 ${machine} 上启动 ${name} 远端登录`)
      onTaskStarted(task)
      toast(`已在 ${machine} 上发起 ${name} 登录`)
    } catch (error) {
      toast(`发起远端登录失败`, { body: error instanceof Error ? error.message : String(error) })
    } finally {
      setStartingLogin(false)
    }
  }

  return (
    <ReasonDialog
      open={open}
      onClose={onClose}
      needsReason={!own}
      title={`${machine} · ${name} 账号与密钥`}
      description={
        agent.reason
          ? `当前状态：${agent.reason}。下发的 Key 经 Link 通道一次性直达该设备本机密钥库（0600），Hub 不落盘不留存。`
          : `密钥将经 Link 通道一次性写入 ${machine} 本机密钥库（0600），只注入给 ${name}，Hub 不留存明文。`
      }
      confirmLabel={filled.length ? '下发 Key 到该设备' : '我已登录，重新检测'}
      onSubmit={async (reason) => {
        if (filled.length && source.setDeviceAgentKey) {
          for (const [env, value] of filled) {
            const task = await source.setDeviceAgentKey(device.nodeId, agent.harness, env, value.trim(), reason)
            onTaskStarted(task)
          }
          toast(`已向 ${machine} 下发 ${name} 的密钥`)
          return
        }
        if (source.probeDeviceAgent) {
          const task = await source.probeDeviceAgent(device.nodeId, agent.harness)
          onTaskStarted(task)
          toast(`已向 ${machine} 发送重新探测指令`)
        }
      }}
    >
      {agent.login?.supportsDeviceLogin && source.loginDeviceAgent && (
        <div className="dev-login-box">
          <div className="dev-login-head">
            <span className="ov-field-label">远程设备码 / 链接登录</span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={startingLogin || Boolean(loginBusy)}
              onClick={() => void triggerDeviceLogin()}
            >
              {startingLogin || loginBusy ? <LoaderCircle aria-hidden className="spin" /> : <Terminal aria-hidden />}
              {loginBusy ? '登录进行中…' : '在远端启动登录'}
            </button>
          </div>
          <p className="device-meta">设备端将启动登录流程并把授权链接或设备码实时回传到这里，无需 SSH 上去敲命令。</p>
          {activeLoginTask && <TaskLogCard task={activeLoginTask} />}
        </div>
      )}
      {agent.login && (
        <div className="ax-login">
          <CopySnippet label={`或在 ${machine} 终端手动运行`} value={agent.login.command} />
          <span className="faint">{agent.login.hint}</span>
        </div>
      )}
      {keys.map((key) => (
        <label key={key.env} className="ov-field">
          <span className="ov-field-label">
            {key.label} <span className="mono faint">{key.env}</span> {key.present && <span className="chip">设备已配置</span>}
          </span>
          <input
            className="input mono"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={key.present ? '设备已填过；再填会覆盖' : '粘贴 Key 下发到该设备'}
            value={values[key.env] ?? ''}
            onChange={(e) => setValues((current) => ({ ...current, [key.env]: e.target.value }))}
          />
        </label>
      ))}
    </ReasonDialog>
  )
}

export function DeviceAgentsPanel({
  device,
  source,
  canManage,
  own,
  onChanged,
}: {
  device: PanelDevice
  source: DeviceSetupApi
  canManage: boolean
  own?: boolean
  onChanged: () => void
}) {
  const [tracked, setTracked] = useState<Record<string, DeviceSetupTaskView>>({})
  const [installTarget, setInstallTarget] = useState<DeviceAgentCapability>()
  const [loginTarget, setLoginTarget] = useState<DeviceAgentCapability>()
  const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>({})

  // 合并服务端下发的任务与本地刚发起的任务
  const taskMap = new Map<string, DeviceSetupTaskView>()
  for (const t of device.setupTasks ?? []) taskMap.set(t.id, t)
  for (const t of Object.values(tracked)) taskMap.set(t.id, t)
  const allTasks = [...taskMap.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))

  const activeIds = allTasks
    .filter((t) => t.status === 'queued' || t.status === 'running' || t.status === 'waiting_auth')
    .map((t) => t.id)
    .join(',')

  useEffect(() => {
    if (!activeIds || !source.deviceSetupTask) return
    const ids = activeIds.split(',').filter(Boolean)
    const timer = window.setInterval(async () => {
      let finished = false
      for (const id of ids) {
        const next = await source.deviceSetupTask!(device.nodeId, id).catch(() => undefined)
        if (!next) continue
        setTracked((curr) => ({ ...curr, [next.id]: next }))
        if (next.status === 'succeeded' || next.status === 'failed') finished = true
      }
      if (finished) onChanged()
    }, 1500)
    return () => clearInterval(timer)
  }, [activeIds, device.nodeId, source, onChanged])

  const recordTask = (task: DeviceSetupTaskView) => {
    setTracked((curr) => ({ ...curr, [task.id]: task }))
  }

  const agents = device.agents ?? []
  if (!agents.length && !allTasks.length) return null

  const online = device.status === 'online'
  const operable = canManage && online && Boolean(source.installDeviceAgent)
  const installed = agents.filter((a) => a.state !== 'missing')
  const missing = agents.filter((a) => a.state === 'missing')
  const machine = device.displayName ?? device.nodeId

  const activeTaskFor = (harness: string, kind?: DeviceSetupTaskView['kind']) =>
    allTasks.find((t) => t.agent === harness && (!kind || t.kind === kind) && (t.status === 'queued' || t.status === 'running' || t.status === 'waiting_auth'))

  const recentVisibleTasks = allTasks.filter((t) =>
    t.status === 'queued' || t.status === 'running' || t.status === 'waiting_auth' || (Date.now() - Date.parse(t.updatedAt) < 120_000),
  ).slice(0, 3)

  const probeModels = async (agent: DeviceAgentCapability) => {
    if (!source.probeDeviceAgent) return
    try {
      const task = await source.probeDeviceAgent(device.nodeId, agent.harness, { listModels: true })
      recordTask(task)
      toast(`正在从 ${machine} 查询 ${agent.displayName ?? agent.harness} 模型列表`)
    } catch (error) {
      toast('查询模型失败', { body: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <div className="dev-agents">
      {installed.length > 0 && (
        <div className="dev-agent-grid" aria-label="已安装的 Agent">
          {installed.map((agent) => {
            const name = agent.displayName ?? LINK_HARNESS_LABELS[agent.harness] ?? agent.harness
            const effectiveState: NonNullable<DeviceAgentCapability['state']> =
              activeTaskFor(agent.harness, 'install') ? 'installing'
                : agent.state ?? (agent.available ? 'auth_unknown' : 'error')
            const busyModels = Boolean(activeTaskFor(agent.harness, 'list-models'))
            const canAuth = Boolean(agent.login || agent.keys?.length)
            const modelsOpen = Boolean(expandedModels[agent.harness])
            return (
              <div key={agent.harness} className="dev-agent-row" data-state={effectiveState}>
                <div className="dev-agent-info">
                  <span className="dev-agent-name">{name}</span>
                  {agent.transport && <span className="device-chip-proto">{agent.transport.toUpperCase()}</span>}
                  {agent.version && <span className="dev-agent-ver mono">{agent.version}</span>}
                  <span className="dev-agent-state" data-state={effectiveState}>{STATE_LABEL[effectiveState]}</span>
                  {agent.models && agent.models.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost dev-models-btn"
                      onClick={() => setExpandedModels((m) => ({ ...m, [agent.harness]: !m[agent.harness] }))}
                    >
                      {agent.models.length} 个模型
                    </button>
                  )}
                </div>
                {agent.reason && effectiveState !== 'ready' && (
                  <span className="dev-agent-reason">{agent.reason}</span>
                )}
                {modelsOpen && agent.models && agent.models.length > 0 && (
                  <div className="dev-model-chips">
                    {agent.models.map((model) => <code key={model} className="device-tag mono">{model}</code>)}
                  </div>
                )}
                {operable && (
                  <div className="dev-agent-acts">
                    {canAuth && (effectiveState === 'needs_login' || effectiveState === 'auth_unknown') && (
                      <button type="button" className="btn btn-sm" onClick={() => setLoginTarget(agent)}>
                        <KeyRound aria-hidden /> {effectiveState === 'needs_login' ? '登录 / Key' : '账号与 Key'}
                      </button>
                    )}
                    {canAuth && effectiveState === 'ready' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost btn-icon"
                        title="账号与密钥"
                        aria-label={`${name} 的账号与密钥`}
                        onClick={() => setLoginTarget(agent)}
                      >
                        <KeyRound aria-hidden />
                      </button>
                    )}
                    {source.probeDeviceAgent && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={busyModels}
                        title={`在 ${machine} 上查询 ${name} 可用模型`}
                        onClick={() => void probeModels(agent)}
                      >
                        {busyModels ? <LoaderCircle aria-hidden className="spin" /> : <Boxes aria-hidden />}
                        模型
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {missing.length > 0 && (
        <details className="dev-missing">
          <summary>
            可在这台机器上安装的 Agent（{missing.length} 个：{missing.slice(0, 4).map((a) => a.displayName ?? a.harness).join('、')}{missing.length > 4 ? ' 等' : ''}）
          </summary>
          <div className="dev-missing-list">
            {missing.map((agent) => {
              const name = agent.displayName ?? LINK_HARNESS_LABELS[agent.harness] ?? agent.harness
              const installing = Boolean(activeTaskFor(agent.harness, 'install'))
              return (
                <div key={agent.harness} className="dev-missing-row">
                  <div className="dev-agent-info">
                    <span className="dev-agent-name">{name}</span>
                    {agent.installable && <span className="device-chip-proto">{agent.installable.toUpperCase()}</span>}
                    {!agent.installable && agent.manual && <span className="device-meta">{agent.manual}</span>}
                  </div>
                  {operable && agent.installable ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={installing}
                      title={agent.installCommand ? `在 ${machine} 上执行：${agent.installCommand}` : undefined}
                      onClick={() => setInstallTarget(agent)}
                    >
                      {installing ? <LoaderCircle aria-hidden className="spin" /> : <Download aria-hidden />}
                      {installing ? '安装中' : '安装'}
                    </button>
                  ) : (
                    <span className="device-meta">{!online ? '离线' : agent.installable ? '仅 Owner 可装' : '需手动安装'}</span>
                  )}
                </div>
              )
            })}
          </div>
        </details>
      )}

      {recentVisibleTasks.length > 0 && (
        <div className="dev-tasks">
          {recentVisibleTasks.map((task) => <TaskLogCard key={task.id} task={task} />)}
        </div>
      )}

      {installTarget && (
        <ReasonDialog
          open={Boolean(installTarget)}
          onClose={() => setInstallTarget(undefined)}
          needsReason={!own}
          title={`在 ${machine} 上安装 ${installTarget.displayName ?? installTarget.harness}`}
          description={
            installTarget.installable === 'npm'
              ? '设备端将按内置配方装进 ~/.meshonal/agents，不改全局 npm，不需要管理员权限。'
              : '设备端将按内置配方下载官方安装脚本并在该机器上执行，Hub 不下发任意命令。'
          }
          confirmLabel="派发安装"
          onSubmit={async (reason) => {
            if (!source.installDeviceAgent) return
            const task = await source.installDeviceAgent(device.nodeId, installTarget.harness, reason)
            recordTask(task)
            toast(`已派发到 ${machine} 安装 ${installTarget.displayName ?? installTarget.harness}`)
          }}
        >
          {installTarget.installCommand && <CopySnippet label="设备端将执行" value={installTarget.installCommand} />}
        </ReasonDialog>
      )}

      {loginTarget && (
        <RemoteLoginDialog
          device={device}
          agent={loginTarget}
          source={source}
          own={own}
          activeLoginTask={activeTaskFor(loginTarget.harness, 'login') ?? allTasks.find((t) => t.agent === loginTarget.harness && t.kind === 'login')}
          open={Boolean(loginTarget)}
          onClose={() => setLoginTarget(undefined)}
          onTaskStarted={recordTask}
        />
      )}
    </div>
  )
}

export function ProbeDeviceButton({
  device,
  source,
  disabled,
  onStarted,
}: {
  device: PanelDevice
  source: DeviceSetupApi
  disabled: boolean
  onStarted: () => void
}) {
  const [probing, setProbing] = useState(false)
  if (!source.probeDeviceAgent || device.status !== 'online') return null
  return (
    <button
      type="button"
      className="btn btn-sm"
      disabled={disabled || probing}
      title="在远端设备上重新探测全部 Agent 与登录态"
      onClick={async () => {
        setProbing(true)
        try {
          await source.probeDeviceAgent!(device.nodeId, 'all')
          toast(`已向 ${device.displayName ?? device.nodeId} 发送探测指令`)
          onStarted()
        } catch (error) {
          toast('探测失败', { body: error instanceof Error ? error.message : String(error) })
        } finally {
          setProbing(false)
        }
      }}
    >
      <RefreshCw aria-hidden className={probing ? 'spin' : undefined} /> 探测 Agent
    </button>
  )
}
