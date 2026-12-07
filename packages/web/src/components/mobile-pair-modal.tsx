import { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, QrCode, RefreshCw, Smartphone, Trash2 } from 'lucide-react'
import { createMobilePair, listMobileSessions, revokeMobileSession, type MobilePairInfo, type MobileSessionSummary } from '../api/mobile'
import { qrToSvg } from '../lib/qr'
import { fmtDate, fmtRelative } from '../lib/format'
import { Dialog, toast } from './ui'
import { hubAddress, loopbackHub } from '../pages/devices/model'
import './mobile-pair-modal.css'

/**
 * 手机 App 扫码配对弹窗（docs/design/47）：
 * - 生成 5 分钟一次性二维码（meshonal://pair?hub=...&code=...&v=1）；
 * - 若当前通过 127.0.0.1 访问，提示用户改为手机可达的局域网 / Tailscale / HTTPS 地址后重新生成；
 * - 同屏列出并可一键吊销已配对的手机会话。
 */
export function MobilePairDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [hubUrl, setHubUrl] = useState(() => hubAddress(location.origin))
  const [pair, setPair] = useState<MobilePairInfo>()
  const [sessions, setSessions] = useState<MobileSessionSummary[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const loadSessions = useCallback(() => {
    listMobileSessions().then(setSessions, () => undefined)
  }, [])

  const generate = useCallback(async (targetHub?: string) => {
    setBusy(true)
    setError(undefined)
    setPair(undefined)
    try {
      const next = await createMobilePair(targetHub?.trim() || undefined)
      setPair(next)
      setHubUrl(next.hubUrl)
      loadSessions()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }, [loadSessions])

  // 本机回环打开时交给 Hub 决定地址（配了 MESHONAL_PUBLIC_URL 就用它）；否则沿用浏览器地址，反代后的 https 不会被降成 http
  useEffect(() => {
    if (!open) return
    const origin = hubAddress(location.origin)
    setHubUrl(origin)
    void generate(loopbackHub(origin) ? undefined : origin)
  }, [open, generate])

  // 打开二维码弹窗时每 4 秒轮询一次已配对手机，扫码成功后自动刷新列表
  useEffect(() => {
    if (!open) return
    const timer = setInterval(loadSessions, 4000)
    return () => clearInterval(timer)
  }, [open, loadSessions])

  const svg = useMemo(() => {
    if (!pair) return undefined
    try { return qrToSvg(pair.qrUri) } catch { return undefined }
  }, [pair])

  const isLocal = useMemo(() => {
    try { return loopbackHub(hubUrl) } catch { return false }
  }, [hubUrl])

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast(`已复制${label}`, { tone: 'success', duration: 2000 })
    } catch {
      toast('浏览器不允许复制，请手动复制', { tone: 'failed' })
    }
  }

  const revoke = async (id: string) => {
    try {
      await revokeMobileSession(id)
      loadSessions()
      toast('已退出该手机会话', { tone: 'success', duration: 2000 })
    } catch (err) {
      toast('吊销失败', { tone: 'failed', body: (err as Error).message })
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="配对手机 App（iOS / Android）"
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          完成
        </button>
      }
    >
      <div className="mp-wrap">
          <p className="mp-lead">
            在 iPhone 或 Android 打开 Meshonal App，扫描下方一次性二维码即可直连当前 Hub，随时与个人管家和你的电脑 Agent 对话。
          </p>

          <label className="mp-field">
            <span>手机访问的 Hub 地址</span>
            <div className="mp-url-row">
              <input
                type="url"
                value={hubUrl}
                onChange={(e) => { setHubUrl(e.target.value); setPair(undefined) }}
                disabled={busy}
                placeholder="https://hub.example.com 或 http://192.168.1.10:4870"
              />
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void generate(hubUrl)}>
                <RefreshCw aria-hidden /> 刷新二维码
              </button>
            </div>
            {isLocal && (
              <span className="mp-warn">
                这是本机回环地址，只有同一台电脑上的模拟器能连。真机请先把 Hub 暴露成手机可达的地址（例如 <code>tailscale serve --bg 4870</code> 得到的 https 地址），填到这里再点「刷新二维码」。
              </span>
            )}
          </label>

          {error && <p className="mp-error" role="alert">{error}</p>}

          {pair && (
            <div className="mp-qr-card">
              {svg && (
                <div className="mp-qr-frame">
                  <svg viewBox={`0 0 ${svg.viewBox} ${svg.viewBox}`} width={196} height={196} role="img" aria-label="手机配对二维码">
                    <rect width={svg.viewBox} height={svg.viewBox} fill="#ffffff" />
                    <path d={svg.path} fill="#1d1a17" />
                  </svg>
                </div>
              )}
              <div className="mp-qr-meta">
                <div className="mp-qr-tip">
                  <QrCode aria-hidden />
                  <span>一次性配对码，5 分钟内有效（至 {new Date(pair.expiresAt).toLocaleTimeString()}），扫码后立即作废。</span>
                </div>
                <div className="mp-actions">
                  <button type="button" className="btn btn-sm" onClick={() => void copy('配对链接', pair.qrUri)}>
                    <Copy aria-hidden /> 复制配对链接
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => void copy('手动配对码', pair.code)}>
                    <Copy aria-hidden /> 复制配对码
                  </button>
                </div>
                <code className="mp-code" data-private>{pair.code}</code>
              </div>
            </div>
          )}

          {sessions.length > 0 && (
            <div className="mp-sessions">
              <div className="mp-sessions-head">已配对的手机（{sessions.length}）</div>
              <ul className="mp-session-list">
                {sessions.map((s) => (
                  <li key={s.id} className="mp-session-row">
                    <Smartphone aria-hidden className="mp-session-icon" />
                    <div className="mp-session-main">
                      <strong>{s.deviceName}</strong>
                      <span className="mp-session-meta">
                        {s.platform === 'ios' ? 'iPhone / iOS' : 'Android'}
                        {s.hasPush ? ' · 推送已开' : ''}
                        {' · '}最近活跃 {fmtRelative(s.lastSeenAt)} · 有效至 {fmtDate(s.expiresAt)}
                      </span>
                    </div>
                    <button type="button" className="btn btn-xs btn-ghost" onClick={() => void revoke(s.id)}>
                      <Trash2 aria-hidden /> 退出
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
      </div>
    </Dialog>
  )
}
