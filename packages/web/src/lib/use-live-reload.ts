import { useEffect, useRef } from 'react'
import { onTabReturn } from './visible'

const LIVE_MS = 6_000

/** 有活在跑时定时重新拉数：标签页在后台时跳过，回到前台补一次。paused 返回 true 的那一拍不拉（例如正在播离场动效）。 */
export function useLiveReload(reload: () => void, live: boolean, paused?: () => boolean) {
  const latest = useRef({ reload, paused })
  latest.current = { reload, paused }
  useEffect(() => {
    if (!live) return
    const tick = () => {
      if (!document.hidden && !latest.current.paused?.()) latest.current.reload()
    }
    const timer = setInterval(tick, LIVE_MS)
    const off = onTabReturn(tick)
    return () => {
      clearInterval(timer)
      off()
    }
  }, [live])
}
