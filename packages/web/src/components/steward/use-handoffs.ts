import { useEffect, useState } from 'react'
import { useAsync, useSource } from '../../api'
import { currentPlatformIdentity, stewardUser } from '../../lib/acting-user'
import { toast } from '../ui'
import { linkKey, mergeHandoffs, readHandoffs, saveHandoff, type HandoffLink } from './handoff'

export function handoffIdentity() {
  const account = currentPlatformIdentity()
  return account?.mode === 'gateway' ? 'account:' + (account.account?.id ?? account.id ?? '') : 'local:' + (stewardUser() ?? '')
}

export function useHandoffs(thread?: string) {
  const ds = useSource()
  const user = handoffIdentity()
  const enabled = !!thread && !ds.mock && !!ds.stewardHandoffs
  const [pending, setPending] = useState(() => readHandoffs(user))
  const [saving, setSaving] = useState(false)
  const remote = useAsync(async (s) => enabled ? (await s.stewardHandoffs!(thread!)).items : [], [thread, enabled, user])
  const { links, pending: unsynced } = mergeHandoffs(thread ?? '', remote.data ?? [], pending)
  const reload = remote.reload
  useEffect(() => {
    if (!enabled) return
    const refresh = () => { if (!document.hidden && user === handoffIdentity()) reload() }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [thread, enabled, user])

  async function sync(link: HandoffLink) {
    if (handoffIdentity() !== user || ds.mock) return
    const { from, message, to, space, requirement } = link
    saveHandoff(link, user)
    setPending((list) => [link, ...list.filter((l) => linkKey(l) !== linkKey(link))])
    setSaving(true)
    try {
      if (!ds.saveStewardHandoff) throw new Error('Hub 未提供交接记录接口')
      await ds.saveStewardHandoff(from, { message, to, space, requirement })
      saveHandoff(link, user, true)
      setPending((list) => list.filter((l) => linkKey(l) !== linkKey(link)))
      if (handoffIdentity() === user) reload()
    } catch {
      toast('交接已完成，回链还未同步', { tone: 'waiting', body: '可在原会话重试同步，无需再次派工或创建需求。' })
    } finally {
      setSaving(false)
    }
  }
  return {
    links: thread && !ds.mock ? links : [],
    unsynced, saving, sync, reload, error: enabled && remote.error,
  }
}
