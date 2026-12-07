import { Github, KeyRound } from 'lucide-react'
import { PROVIDER_COLORS, type LoginProviderKind } from '../api/auth'
import './login-mark.css'

/** 登录方式的标识：GitHub 用 lucide 线稿，其余用品牌色底的单字，不搬运各家 logo。 */
export function LoginMark({ kind, size = 18 }: { kind: LoginProviderKind; size?: number }) {
  if (kind === 'github') return <Github aria-hidden width={size} height={size} />
  if (kind === 'oidc') return <KeyRound aria-hidden width={size} height={size} />
  const letter = kind === 'feishu' ? '飞' : kind === 'wechat' ? '微' : 'G'
  return (
    <span aria-hidden className="login-mark" style={{ width: size, height: size, fontSize: size * 0.62, background: PROVIDER_COLORS[kind] }}>
      {letter}
    </span>
  )
}
