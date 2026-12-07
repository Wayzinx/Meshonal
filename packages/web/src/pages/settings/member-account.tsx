import { useEffect, useState } from 'react'
import { Check, Copy, Link2 } from 'lucide-react'
import { createInvite, hubUsers, type HubUser, type MemberInvite } from '../../api/auth'
import { AccountAvatar } from '../../components/account-menu'
import { Dialog } from '../../components/ui'
import { currentPlatformIdentity } from '../../lib/acting-user'
import { fmtDate } from '../../lib/format'

/** 内置登录时，成员 id 对应的账号（docs/design/44）。没启用登录时返回 undefined。 */
export function useMemberAccounts(): Map<string, HubUser> | undefined {
  const login = Boolean(currentPlatformIdentity()?.account)
  const [accounts, setAccounts] = useState<Map<string, HubUser>>()
  useEffect(() => {
    if (login) hubUsers().then((list) => setAccounts(new Map(list.map((user) => [user.id, user]))), () => setAccounts(new Map()))
  }, [login])
  return login ? accounts ?? new Map() : undefined
}

/** 成员行里的账号状态：已认领显示头像；未认领（且已保存）可以生成一次性邀请链接。 */
export function MemberAccount({ spaceId, memberId, name, account, saved }: { spaceId: string; memberId: string; name: string; account?: HubUser; saved: boolean }) {
  const [invite, setInvite] = useState<MemberInvite>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  if (account) return (
    <span className="member-account" title={`${account.name} 已登录认领这个成员`}>
      <AccountAvatar account={account} size={20} /> 已认领
    </span>
  )
  if (!saved) return null
  const generate = async () => {
    setBusy(true)
    setError(undefined)
    try { setInvite(await createInvite(spaceId, memberId)) } catch (failure) { setError((failure as Error).message) } finally { setBusy(false) }
  }
  return (
    <>
      <button type="button" className="member-invite" onClick={() => void generate()} disabled={busy}>
        <Link2 aria-hidden /> {busy ? '生成中…' : '邀请链接'}
      </button>
      {error && <span className="field-error" role="alert">{error}</span>}
      <Dialog open={Boolean(invite)} onClose={() => { setInvite(undefined); setCopied(false) }} title={`邀请 ${name}`}
        description={`对方打开链接、用任意一种已启用的方式登录后，就成为这个空间的 ${name}（${memberId}）。链接只能用一次，${invite ? fmtDate(invite.expiresAt) : ''} 前有效；重新生成会让旧链接作废。`}>
        {invite && (
          <div className="member-invite-url">
            <code className="mono">{invite.url}</code>
            <button type="button" className="btn btn-sm" onClick={() => void navigator.clipboard?.writeText(invite.url).then(() => setCopied(true), () => setCopied(false))}>
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />} {copied ? '已复制' : '复制'}
            </button>
          </div>
        )}
      </Dialog>
    </>
  )
}
