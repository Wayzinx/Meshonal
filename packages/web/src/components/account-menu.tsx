import { useRef, useState } from 'react'
import { LogOut, UserRound } from 'lucide-react'
import { logout, type AccountSummary } from '../api/auth'
import { navigate } from '../lib/router'
import { Avatar } from './ui'
import { Menu } from './ui/menu'
import './account-menu.css'

/** 登录方给了头像就用头像，没有时退回首字母头像。 */
export function AccountAvatar({ account, size = 24 }: { account: Pick<AccountSummary, 'id' | 'name' | 'avatarUrl'>; size?: 20 | 24 | 32 }) {
  if (!account.avatarUrl) return <Avatar name={account.name} id={account.id} size={size} />
  return <img className="account-avatar" src={account.avatarUrl} alt="" width={size} height={size} referrerPolicy="no-referrer" loading="lazy" />
}

/** 侧栏底部的账号入口（只在内置登录时出现）：账号与登录方式、退出。 */
export function AccountMenu({ account }: { account: AccountSummary }) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const signOut = async () => {
    await logout().catch(() => undefined)
    location.assign('/login')
  }
  return (
    <>
      <button ref={button} type="button" className="sb-account" onClick={() => setOpen(true)} aria-haspopup="menu" aria-expanded={open} title={`${account.name}（${account.id}）`}>
        <AccountAvatar account={account} />
        <span className="sb-account-name">{account.name}</span>
      </button>
      <Menu open={open} onClose={() => setOpen(false)} anchor={button} placement="top-start" ariaLabel="账号" minWidth={220} items={[
        { id: 'account', section: account.email ?? account.id, label: '账号与登录方式', icon: UserRound, onSelect: () => navigate('/account') },
        { id: 'logout', label: '退出登录', icon: LogOut, danger: true, separator: true, onSelect: () => void signOut() },
      ]} />
    </>
  )
}
