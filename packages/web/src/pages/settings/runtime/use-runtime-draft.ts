import { useState } from 'react'
import type { RuntimeConfig } from '@meshonal/core'

/** 配置刷新不自动替换草稿或基线；只有重开/显式重载才重置，防止旧草稿搭配新 revision 覆盖队友。 */
export function useRuntimeDraft<T>(open: boolean, cfg: RuntimeConfig, identity: string, init: (cfg: RuntimeConfig) => T) {
  const create = (config: RuntimeConfig) => {
    const d = init(config)
    return { d, original: JSON.stringify(d), revision: config.revision, session: `${open}:${identity}` }
  }
  const [state, setState] = useState(() => create(cfg))
  const session = `${open}:${identity}`
  if (session !== state.session) setState(create(cfg))
  const setD = (next: T | ((d: T) => T)) => setState((s) => ({ ...s, d: typeof next === 'function' ? (next as (d: T) => T)(s.d) : next }))
  return { d: state.d, setD, revision: state.revision, dirty: JSON.stringify(state.d) !== state.original, reset: (config: RuntimeConfig) => setState(create(config)) }
}
