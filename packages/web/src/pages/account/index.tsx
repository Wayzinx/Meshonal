import { useCallback, useEffect, useState } from 'react'
import { Link2, LogOut, Monitor, QrCode, ShieldCheck, Smartphone, Unlink } from 'lucide-react'
import { account as loadAccount, authConfig, hubUsers, linkLogin, logout, revokeSession, setUserDisabled, unlinkLogin, type AccountDetail, type AuthConfig, type HubUser } from '../../api/auth'
import { listMobileSessions, revokeMobileSession, type MobileSessionSummary } from '../../api/mobile'
import { AccountAvatar } from '../../components/account-menu'
import { MobilePairDialog } from '../../components/mobile-pair-modal'
import { useCrumbs } from '../../components/layout'
import { LoginMark } from '../../components/login-mark'
import { EmptyState, ErrorState, PageHeader, SkeletonRows, Switch, toast } from '../../components/ui'
import { fmtDate, fmtRelative } from '../../lib/format'
import './account.css'

const browser = (agent = '') => {
  const os = /Mac OS X/.test(agent) ? 'macOS' : /Windows/.test(agent) ? 'Windows' : /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iOS' : /Linux/.test(agent) ? 'Linux' : ''
  const app = /Edg\//.test(agent) ? 'Edge' : /Chrome\//.test(agent) ? 'Chrome' : /Firefox\//.test(agent) ? 'Firefox' : /Safari\//.test(agent) ? 'Safari' : ''
  return [app, os].filter(Boolean).join(' · ') || '未知浏览器'
}

/** 账号页（docs/design/44）：资料、登录方式、登录设备；管理员额外管理 Hub 上的账号。 */
export function AccountPage() {
  useCrumbs([{ label: '账号' }], [])
  const [state, setState] = useState<{ detail?: AccountDetail; config?: AuthConfig; mobile?: MobileSessionSummary[]; error?: Error }>({})
  const [pairOpen, setPairOpen] = useState(false)
  const load = useCallback(() => {
    Promise.all([loadAccount(), authConfig(), listMobileSessions().catch(() => [])]).then(
      ([detail, config, mobile]) => setState({ detail, config, mobile }),
      (error: Error) => setState({ error }),
    )
  }, [])
  useEffect(load, [load])

  if (state.error) return <div className="page"><ErrorState error={state.error} onRetry={load} /></div>
  if (!state.detail || !state.config) return <div className="page"><SkeletonRows rows={6} /></div>
  const { detail, config } = state
  const { user } = detail
  const run = async (what: string, action: () => Promise<unknown>) => {
    try { await action(); load() } catch (error) { toast(`${what}失败`, { tone: 'failed', body: (error as Error).message }) }
  }
  const link = async (provider: string) => {
    try { location.assign((await linkLogin(provider)).url) } catch (error) { toast('绑定失败', { tone: 'failed', body: (error as Error).message }) }
  }

  return (
    <div className="page account-page">
      <PageHeader title="账号" description="你在这个 Hub 上的身份。成员 ID 就是各空间成员表里的那个 ID，权限按它计算。" />

      <section className="card account-card">
        <div className="account-profile">
          <AccountAvatar account={user} size={32} />
          <div className="account-who">
            <strong>{user.name}</strong>
            <span className="account-meta">成员 ID <code>{user.id}</code>{user.email ? ` · ${user.email}` : ''}</span>
          </div>
          {user.admin && <span className="chip"><ShieldCheck aria-hidden /> Hub 管理员</span>}
        </div>
      </section>

      <section className="card account-card">
        <header className="card-head"><h2 className="card-title">登录方式</h2></header>
        <ul className="account-rows">
          {config.providers.map((provider) => {
            const linked = detail.identities.filter((identity) => identity.provider === provider.id)
            return linked.length ? linked.map((identity) => (
              <li key={`${identity.provider}:${identity.subject}`} className="account-row">
                <LoginMark kind={provider.kind} />
                <span className="account-row-main">{provider.label}<span className="account-meta">{identity.login ?? identity.subject} · {fmtRelative(identity.linkedAt)}绑定</span></span>
                <button type="button" className="btn btn-sm btn-ghost" disabled={detail.identities.length <= 1} title={detail.identities.length <= 1 ? '至少要保留一种登录方式' : undefined}
                  onClick={() => void run('解绑', () => unlinkLogin(identity.provider, identity.subject))}><Unlink aria-hidden /> 解绑</button>
              </li>
            )) : (
              <li key={provider.id} className="account-row">
                <LoginMark kind={provider.kind} />
                <span className="account-row-main">{provider.label}<span className="account-meta">未绑定</span></span>
                <button type="button" className="btn btn-sm" onClick={() => void link(provider.id)}><Link2 aria-hidden /> 绑定</button>
              </li>
            )
          })}
        </ul>
      </section>

      <section className="card account-card">
        <header className="card-head"><h2 className="card-title">登录设备</h2></header>
        <ul className="account-rows">
          {detail.sessions.map((session) => (
            <li key={session.id} className="account-row">
              <Monitor aria-hidden className="account-row-icon" />
              <span className="account-row-main">
                {browser(session.userAgent)}{session.current && <span className="chip account-current">当前</span>}
                <span className="account-meta">{fmtRelative(session.createdAt)}登录 · 有效至 {fmtDate(session.expiresAt)}，期间使用会自动续期</span>
              </span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => void (session.current
                ? logout().finally(() => location.assign('/login'))
                : run('退出该设备', () => revokeSession(session.id)))}>
                <LogOut aria-hidden /> 退出
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="card account-card">
        <header className="card-head">
          <h2 className="card-title">手机 App（iOS / Android）</h2>
          <button type="button" className="btn btn-sm" onClick={() => setPairOpen(true)}><QrCode aria-hidden /> 扫码配对手机</button>
        </header>
        {state.mobile?.length ? (
          <ul className="account-rows">
            {state.mobile.map((session) => (
              <li key={session.id} className="account-row">
                <Smartphone aria-hidden className="account-row-icon" />
                <span className="account-row-main">
                  {session.deviceName}
                  <span className="account-meta">
                    {session.platform === 'ios' ? 'iPhone / iOS' : 'Android'}
                    {session.hasPush ? ' · 推送已开' : ''}
                    {' · '}最近活跃 {fmtRelative(session.lastSeenAt)} · 有效至 {fmtDate(session.expiresAt)}
                  </span>
                </span>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => void run('退出该手机', () => revokeMobileSession(session.id))}>
                  <LogOut aria-hidden /> 退出
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState compact title="还没有配对手机" body="点击右上角「扫码配对手机」，在 iPhone / Android App 中扫描二维码即可直连当前 Hub。" />
        )}
      </section>

      <MobilePairDialog open={pairOpen} onClose={() => { setPairOpen(false); load() }} />

      {user.admin && <HubAccounts me={user.id} labels={Object.fromEntries(config.providers.map((provider) => [provider.id, provider.label]))} />}
    </div>
  )
}

function HubAccounts({ me, labels }: { me: string; labels: Record<string, string> }) {
  const [users, setUsers] = useState<HubUser[]>()
  const [error, setError] = useState<Error>()
  const load = useCallback(() => { hubUsers().then(setUsers, setError) }, [])
  useEffect(load, [load])
  const toggle = async (user: HubUser, disabled: boolean) => {
    try { await setUserDisabled(user.id, disabled); load() } catch (failure) { toast('修改失败', { tone: 'failed', body: (failure as Error).message }) }
  }
  return (
    <section className="card account-card">
      <header className="card-head"><h2 className="card-title">Hub 上的账号</h2></header>
      {error ? <ErrorState error={error} onRetry={load} /> : !users ? <SkeletonRows rows={3} /> : !users.length ? <EmptyState title="还没有账号" /> : (
        <ul className="account-rows">
          {users.map((user) => (
            <li key={user.id} className="account-row">
              <AccountAvatar account={user} />
              <span className="account-row-main">
                {user.name} <code className="account-meta">{user.id}</code>
                <span className="account-meta">{[user.emails?.[0], user.providers?.map((id) => labels[id] ?? id).join(' / '), user.lastLoginAt ? `${fmtRelative(user.lastLoginAt)}登录` : '还没登录过'].filter(Boolean).join(' · ')}</span>
              </span>
              <Switch on={!user.disabled} label={user.disabled ? '已停用' : '可登录'} disabled={user.id === me} onChange={(on) => void toggle(user, !on)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
