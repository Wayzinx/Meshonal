import type { CatalogList, HarnessInfo } from '@meshonal/core'
import type { SpaceDevice } from '../../api/devices.js'
import { harnessMeta, isTestOnly } from '../../lib/harness-meta.js'

export const deviceStatus = { online: '在线', offline: '离线', pending: '待配对' } as const
export const runtimePath = (device?: SpaceDevice) => `/settings?tab=runtime${device ? `&device=${encodeURIComponent(device.nodeId)}` : ''}`

// Hub 没有 Link nodeId。用缺省选择表示本机，不占用远端可能注册的名字（包括 hub）。
export function runtimeDevices(devices: SpaceDevice[]) {
  return devices.filter(d => !d.personal || (d.personal.mine && d.personal.approved))
}

export interface DeviceRuntimeRow {
  id: string
  name: string
  icon?: string
  state: 'ready' | 'auth_unknown' | 'needs_login' | 'unavailable'
  note?: string
  models: string[]
  modelNote?: string
  modelsPending?: boolean
}

export function hubRows(harnesses: Array<HarnessInfo & { own?: CatalogList }>): DeviceRuntimeRow[] {
  return harnesses.filter(h => h.available && !isTestOnly(h) && !h.hidden && !h.override?.disabled && !h.capabilities.requiresProvider).map(h => {
    const meta = harnessMeta(h)
    const models = h.own?.models.filter(m => !m.deprecated).map(m => m.id) ?? []
    return { id: h.id, name: meta.name, icon: meta.icon, models,
      state: h.ownReady === false ? 'needs_login' : h.ownReady ? 'ready' : 'auth_unknown',
      note: h.ownReason ?? meta.own,
      // ux-audit: ok 服务端目录用此标记表示探测未结束，界面渲染骨架而不是原文。
      modelsPending: h.own?.error === '正在获取…',
      modelNote: h.own?.error && models.length ? '本次未取到新清单，显示上次结果' : h.own?.error
        ?? (h.own?.source === 'cache' && models.length ? '上次探测' : h.own?.source === 'preset' && models.length ? '预设目录' : undefined),
    }
  })
}

export function remoteRows(device: SpaceDevice): DeviceRuntimeRow[] {
  if (device.personal && (!device.personal.mine || !device.personal.approved)) return []
  // 旧版单 Harness 节点只登记执行器，不报告账号或模型；auto 不是执行器。
  if (!device.agents?.length && !device.personal && device.status === 'online' && device.harness !== 'auto') {
    return [{ id: device.harness, name: device.harness, models: [], state: 'auth_unknown', note: '设备登记的执行器' }]
  }
  return (device.agents ?? []).filter(a => (!device.personal || device.personal.allowedAgents.includes(a.harness)) && a.state !== 'missing' && a.state !== 'installing').map(a => ({
    id: a.harness, name: a.displayName ?? a.harness, models: a.models ?? [], note: a.reason,
    state: a.state === 'needs_login' ? 'needs_login' : !a.available || a.state === 'error' ? 'unavailable' : a.state === 'ready' ? 'ready' : 'auth_unknown',
  }))
}
