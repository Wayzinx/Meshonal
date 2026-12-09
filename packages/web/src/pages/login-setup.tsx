import { useEffect, useState, type FormEvent } from 'react'
import { ArrowRight, Check, Copy, KeyRound } from 'lucide-react'
import { generateSetupCode, setupLogin, startLoginSetup, type HubLoginSetup, type SetupProvider } from '../api/auth.js'
import { SelectMenu, SkeletonRows } from '../components/ui.js'
import { LoginShell } from './login.js'

const PROVIDERS = [
  { value: 'feishu', label: '飞书 / Lark' }, { value: 'github', label: 'GitHub' },
  { value: 'google', label: 'Google' }, { value: 'wechat', label: '微信开放平台' },
] as const

export function LoginSetupPage() {
  const query = new URLSearchParams(location.search)
  const demo = query.get('mock') === '1' || import.meta.env.VITE_MOCK === '1'
  const [info, setInfo] = useState<HubLoginSetup>()
  const [provider, setProvider] = useState<SetupProvider>('feishu')
  const [region, setRegion] = useState<'cn' | 'intl'>('cn')
  const [clientId, setClientId] = useState(''), [secret, setSecret] = useState(''), [code, setCode] = useState('')
  const [reuse, setReuse] = useState(true), [busy, setBusy] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generatedNotice, setGeneratedNotice] = useState('')
  const [copiedCallback, setCopiedCallback] = useState(false)
  const [error, setError] = useState(query.get('result') === 'cancelled' ? '授权未完成，登录方式没有启用。'
    : query.get('result') === 'failed' ? '验证没有通过，登录方式未启用。请检查应用 ID、密钥和回调地址后重试。' : '')
  const read = () => setupLogin().then(setInfo, () => setInfo({ available: false, enabled: false, providers: [], reason: '读取登录设置失败。请确认 Hub 已升级并可访问。' }))
  useEffect(() => { if (!demo) void read() }, [demo])
  const useFeishuApp = provider === 'feishu' && !!info?.reuseFeishu && reuse
  const ready = Boolean(info?.available && info.origin && info.origin === location.origin)
  async function generateCode() {
    if (demo || !ready || busy || generating) return
    setGenerating(true); setError(''); setGeneratedNotice('')
    try {
      const result = await generateSetupCode()
      setCode(result.code)
      setGeneratedNotice('已生成并自动填入本次一次性配置码，直接点击下方验证即可。')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setGenerating(false)
    }
  }
  async function copyCallback() {
    if (!callback) return
    try {
      await navigator.clipboard.writeText(callback)
      setCopiedCallback(true)
      setTimeout(() => setCopiedCallback(false), 1800)
    } catch {}
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (demo || !ready || busy || !code.trim() || !useFeishuApp && (!clientId.trim() || !secret.trim())) return
    setBusy(true); setError('')
    try {
      const { url } = await startLoginSetup({ provider, code: code.trim(), ...(useFeishuApp ? { reuseFeishu: true } : { clientId, secret, region }) })
      setSecret(''); setCode(''); location.assign(url)
    } catch (error) { setError((error as Error).message); setBusy(false) }
  }
  const callback = info?.origin ? `${info.origin}/api/auth/callback/${provider}` : ''
  return <LoginShell title="配置 Hub 登录" setup>
    <p className="login-note">这是整台 Hub 的登录设置，和空间的飞书群、GitHub Issue 等消息渠道分开。</p>
    {demo ? <p className="login-note">演示数据只读，不能配置登录。</p> : !info ? <SkeletonRows rows={3} /> : info.enabled ? <>
      <p className="login-note">登录已启用：{info.providers.map(method => method.label).join('、')}。已登录的用户可在账号页绑定其他已启用的方式。</p>
      <a href="/login" className="btn btn-primary login-wide">打开登录页 <ArrowRight aria-hidden /></a>
    </> : !ready ? <>
      <p className="login-note" role="status">{info.reason ?? '请从指定的 Hub 地址打开首次配置。'}</p>
      {info.origin && <a className="btn" href={`${info.origin}/login/setup`}>打开指定地址 <ArrowRight aria-hidden /></a>}
      <button type="button" className="btn" onClick={() => void read()}>刷新配置状态</button>
    </> : <form className="login-setup-form" onSubmit={submit} aria-busy={busy}>
      <div className="login-setup-field">
        <label htmlFor="setup-provider">登录方式</label>
        <SelectMenu id="setup-provider" ariaLabel="登录方式" value={provider} options={PROVIDERS} disabled={busy}
          onChange={next => { setProvider(next); setClientId(''); setSecret(''); setError('') }} />
      </div>
      {provider === 'feishu' && info.reuseFeishu && <label className="login-setup-check"><input type="checkbox" checked={reuse} disabled={busy} onChange={e => { setReuse(e.target.checked); setSecret('') }} /> 复用 Hub 已配置的飞书应用</label>}
      {!useFeishuApp && <>
        {provider === 'feishu' && <div className="login-setup-field">
          <label htmlFor="setup-region">应用区域</label>
          <SelectMenu id="setup-region" ariaLabel="应用区域" value={region} onChange={setRegion} disabled={busy}
            options={[{ value: 'cn', label: '飞书' }, { value: 'intl', label: 'Lark' }]} />
        </div>}
        <div className="login-setup-fields">
          <label className="login-setup-field">{provider === 'feishu' || provider === 'wechat' ? 'App ID' : 'Client ID'}
            <input className="input mono" value={clientId} onChange={e => setClientId(e.target.value)} maxLength={512} autoComplete="off" spellCheck={false} required disabled={busy} />
          </label>
          <label className="login-setup-field">{provider === 'feishu' || provider === 'wechat' ? 'App Secret' : 'Client Secret'}
            <input className="input mono" type="password" value={secret} onChange={e => setSecret(e.target.value)} maxLength={512} autoComplete="off" required disabled={busy} />
          </label>
        </div>
      </>}
      <div className="login-setup-field">
        <label htmlFor="setup-callback">回调地址</label>
        <div className="login-setup-inline">
          <input id="setup-callback" className="input mono" readOnly value={callback} onFocus={e => e.currentTarget.select()} />
          <button type="button" className="btn btn-sm" onClick={() => void copyCallback()}>
            {copiedCallback ? <><Check aria-hidden /> 已复制</> : <><Copy aria-hidden /> 复制</>}
          </button>
        </div>
        <span className="faint">先将这条地址登记到登录方的应用设置。</span>
      </div>
      <div className="login-setup-field">
        <label htmlFor="setup-code">一次性配置码</label>
        <div className="login-setup-inline">
          <input id="setup-code" className="input mono" type="password" value={code} onChange={e => { setCode(e.target.value); setGeneratedNotice('') }} maxLength={96} autoComplete="off" required disabled={busy} />
          {info.localDirect && (
            <button type="button" className="btn btn-sm" disabled={busy || generating} aria-busy={generating || undefined} onClick={() => void generateCode()}>
              <KeyRound aria-hidden /> {generating ? '生成配置码' : '直接生成'}
            </button>
          )}
        </div>
        {generatedNotice
          ? <span className="login-setup-ok" role="status">{generatedNotice}</span>
          : info.localDirect
            ? <span className="faint">当前为本机直连 Hub，可直接点击右侧「直接生成」自动填入，或在终端运行 <code>meshonal auth setup-code</code> 查看。</span>
            : <span className="faint">在 Hub 宿主机运行 <code>meshonal auth setup-code</code> 或查看启动日志获取。请勿发到聊天或填进工单。</span>}
      </div>
      <p className="login-note">{info.owner ? <>授权成功后将认领 <strong>{info.owner.spaceId} / {info.owner.memberId}</strong>，成为首个 Hub 管理员。</> : '授权成功后将认领第一个空间的 owner，成为首个 Hub 管理员。'} 此后访问 Hub 需要登录；取消授权不会改变当前访问方式。</p>
      {error && <p className="login-alert" role="alert">{error}</p>}
      <button className="btn btn-primary login-wide" type="submit" disabled={busy || !code.trim() || (!useFeishuApp && (!clientId.trim() || !secret.trim()))}>
        {busy ? '等待授权页' : '验证账号并启用登录'} <ArrowRight aria-hidden />
      </button>
    </form>}
    <a href="/" className="btn btn-ghost login-wide">返回 Meshonal</a>
  </LoginShell>
}
