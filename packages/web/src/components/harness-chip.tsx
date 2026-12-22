import { ChevronRight } from 'lucide-react'
import type { HarnessInfo, HarnessSelector } from '@meshonal/core'
import { BrandIcon, harnessIconKey } from './brand/brand-icon'
import { harnessMeta, readableReason } from '../lib/harness-meta'
import { harnessDisplayName } from '../lib/harness-name'
import './harness-chip.css'

/** 执行器 id → 冷却说明（什么时候恢复）；没在冷却的不在里面。 */
export type CoolingNotes = ReadonlyMap<string, string>

/** 执行器在界面上的名字：装在本机的按探测到的名字，其余按 id 认。 */
export function harnessNameOf(id: string, harnesses?: HarnessInfo[]): string {
  const h = harnesses?.find((x) => x.id === id)
  return h ? harnessMeta(h).name : harnessDisplayName(id)
}

const remote = ({ target }: HarnessSelector) => Boolean(target && (target.locality === 'remote' || target.nodeId || target.platform || target.tags?.length))

/** 一个执行器：图标 + 名字 · 模型 · 强度。用不了、在冷却时标出来，原因放在悬浮说明里。 */
export function HarnessChip({ s, harnesses, cooling, brief }: { s: HarnessSelector; harnesses?: HarnessInfo[]; cooling?: CoolingNotes; /** 只写名字，模型放悬浮说明（备用）。 */ brief?: boolean }) {
  const h = harnesses?.find((x) => x.id === s.harness)
  const name = harnessNameOf(s.harness, harnesses)
  const rest = [s.model, s.effort, remote(s) && '远端设备'].filter(Boolean).join(' · ')
  // 派到远端设备的，本机装没装不说明问题
  const down = remote(s) || !harnesses ? undefined : !h ? '空间里没有这个执行器' : h.override?.disabled ? '已隐藏' : h.available ? undefined : readableReason(h.reason)
  const why = down ?? cooling?.get(s.harness)
  return (
    <span className="hchip" data-state={down ? 'down' : why ? 'cooling' : undefined} title={[[name, rest].filter(Boolean).join(' · '), why].filter(Boolean).join('\n')}>
      <BrandIcon k={h ? harnessMeta(h).icon : harnessIconKey({ id: s.harness })} label={name} size={14} />
      <span className="hchip-name">{name}</span>
      {!brief && rest && <span className="hchip-rest mono">{rest}</span>}
      {why && <span className="hchip-why">{down ? '用不了' : '冷却中'}</span>}
    </span>
  )
}

/** 主选在前，后面是用不了时按顺序换的；没有可换的，分清是说好只用它，还是还没排。 */
export function HarnessChain({ s, harnesses, cooling }: { s: HarnessSelector; harnesses?: HarnessInfo[]; cooling?: CoolingNotes }) {
  return (
    <span className="hchain">
      <HarnessChip s={s} harnesses={harnesses} cooling={cooling} />
      {s.fallback?.map((f, i) => (
        <span key={i} className="hchain-next">
          <ChevronRight aria-label="用不了时换" />
          <HarnessChip s={f} harnesses={harnesses} cooling={cooling} brief />
        </span>
      ))}
      {!s.fallback?.length && <span className="hchain-only">{s.fallback ? '只用这一个' : '没有备用'}</span>}
    </span>
  )
}
