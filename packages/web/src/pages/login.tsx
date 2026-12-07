import { useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, LogOut, TriangleAlert } from 'lucide-react'
import { authConfig, loginHref, logout, type AuthConfig } from '../api/auth'
import { LoginMark } from '../components/login-mark'
import { Bee } from '../components/mascot'
import { MeshonalLoader } from '../components/meshonal'
import './login.css'

const ERRORS: Record<string, string> = {
  not_invited: '这个账号还没有被邀请',
  invite_invalid: '邀请链接不能用',
  state_invalid: '登录已过期',
  provider_error: '登录没有完成',
  disabled: '账号已停用',
  identity_taken: '这个外部账号已经绑定在别人名下',
}

/** 在 DataProvider 之外渲染：没登录时连不上任何空间接口。 */
export function LoginPage() {
  const query = new URLSearchParams(location.search)
  const next = query.get('next') ?? '/'
  const invite = query.get('invite') ?? undefined
  const bootstrap = query.get('bootstrap') ?? undefined
  const error = query.get('error')
  const title = error ? ERRORS[error] ?? '登录失败' : ''
  // 服务端的说明常以同一句开头（"这个账号还没有被邀请：……"），标题已经说了就只留后半句
  const raw = query.get('message') ?? ''
  const message = (title && raw.startsWith(title) ? raw.slice(title.length).replace(/^[：:，,。\s]+/, '') : raw) || undefined
  const [config, setConfig] = useState<AuthConfig | 'failed'>()

  useEffect(() => {
    authConfig().then(setConfig, () => setConfig('failed'))
  }, [])
  // 已登录又不是来认领邀请的：直接回去
  useEffect(() => {
    if (config && config !== 'failed' && config.user && !invite && !bootstrap && !error) location.replace(next.startsWith('/') && !next.startsWith('//') ? next : '/')
  }, [config, invite, bootstrap, error, next])

  if (!config) return <div className="login-page"><MeshonalLoader label="正在打开登录" /></div>
  if (config === 'failed') return <LoginShell title="连不上 Hub"><p className="login-note">登录服务暂时无法访问，请刷新页面重试。</p></LoginShell>
  if (!config.enabled) return (
    <LoginShell title="这个 Hub 没有启用登录">
      <p className="login-note">本机模式不需要账号。团队部署时，在 Hub 上配置 GitHub、飞书、Google、微信或企业 SSO 后才会出现登录。</p>
      <a className="btn btn-primary login-wide" href="/login/setup">配置 Hub 登录 <ArrowRight aria-hidden /></a>
      <a className="btn login-wide" href="/">继续本机使用</a>
    </LoginShell>
  )

  const signOut = async () => {
    await logout().catch(() => undefined)
    location.reload()
  }

  return (
    <LoginShell title={invite ? '接受空间邀请' : bootstrap ? '认领第一个账号' : '登录 Meshonal'}>
      {error && (
        <div className="login-alert" role="alert">
          <TriangleAlert aria-hidden />
          <div>
            <strong>{title}</strong>
            {message && <p>{message}</p>}
          </div>
        </div>
      )}
      {query.get('reason') === 'expired' && !error && <p className="login-note">登录已过期或在别处退出了，请重新登录。</p>}
      {invite && <p className="login-note">登录后，你会成为邀请你的空间里对应的成员。邀请链接只能用一次，7 天内有效。</p>}
      {bootstrap && <p className="login-note">这个 Hub 还没有账号。用这个链接登录的人成为管理员，并认领第一个空间的 owner。</p>}

      {config.user ? (
        <div className="login-signed">
          <p className="login-note">你已经以 <strong>{config.user.name}</strong>（{config.user.id}）登录。{invite ? '邀请链接是给还没有账号的人用的；要用另一个账号接受邀请，先退出。' : ''}</p>
          <a className="btn btn-primary login-wide" href="/">进入 Meshonal <ArrowRight aria-hidden /></a>
          <button type="button" className="btn login-wide" onClick={() => void signOut()}><LogOut aria-hidden /> 退出，换个账号</button>
        </div>
      ) : (
        <div className="login-providers">
          {config.providers.map((provider) => (
            <a key={provider.id} className="btn login-provider" href={loginHref(provider.id, { next, invite, bootstrap })}>
              <LoginMark kind={provider.kind} />
              <span>使用 {provider.label} 登录</span>
            </a>
          ))}
        </div>
      )}
      {!config.user && !invite && !bootstrap && (
        <p className="login-foot">第一次来？请空间 owner 在成员里登记你的邮箱，或者发给你一个邀请链接。</p>
      )}
    </LoginShell>
  )
}

export function LoginShell({ title, children, setup = false }: { title: string; children: ReactNode; setup?: boolean }) {
  return (
    <main className="login-page">
      <section className={setup ? 'login-card login-setup' : 'login-card'} aria-labelledby="login-title">
        <div className="login-brand">
          <Bee size={36} logo gapScale={1.8} label="Meshonal" />
          <span>Meshonal</span>
        </div>
        <h1 id="login-title">{title}</h1>
        {children}
      </section>
    </main>
  )
}
