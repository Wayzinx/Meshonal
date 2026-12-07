import { useEffect, useRef } from 'react'
import type { UserDevice } from '@meshonal/core'
import { useAsync, type AsyncState } from '../../api'
import { ApiRequestError } from '../../api/response'

/**
 * 我的设备（docs/design/46 §5）。服务端没有这个接口（老版本、演示数据）时 data 是 null，调用方整块不显示。
 * pollMs：设备上下线、在跑数要跟得上时定时重拉，页面在后台时不拉。
 */
export function useMyDevices(enabled = true, pollMs?: number): AsyncState<UserDevice[] | null> {
  const q = useAsync(async (ds) => {
    if (!enabled || !ds.myDevices) return null
    try {
      return await ds.myDevices()
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) return null
      throw error
    }
  }, [enabled])
  const reload = useRef(q.reload)
  reload.current = q.reload
  useEffect(() => {
    if (!enabled || !pollMs) return
    const t = setInterval(() => { if (!document.hidden) reload.current() }, pollMs)
    return () => clearInterval(t)
  }, [enabled, pollMs])
  return q
}
