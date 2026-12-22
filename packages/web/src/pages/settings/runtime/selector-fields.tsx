import { useMemo, useState } from 'react'
import type { HarnessInfo, HarnessSelector } from '@meshonal/core'
import { SelectMenu } from '../../../components/ui'
import { HarnessPicker } from '../../../components/harness-picker/harness-picker'
import { useRuntimeCatalog } from '../../../components/harness-picker/use-catalog'
import { catalogPending, catalogToPicker, findPicked } from '../../../lib/catalog-picker'
import { harnessMeta } from '../../../lib/harness-meta'
import { PairingPath } from './pairing-matrix'
import { EFFORTS } from './shared'

/**
 * harness × 模型 × effort 选择器；备选、角色档案也用它（docs/design/31 §6、32 §6）。
 * 模型来自模型目录：harness 自带的 + 各 provider 实时列出的；下面一行写这个组合怎么接（直连 / 桥接）或为什么搭不上。
 * 目录里没有的模型 ID 可以手填。
 */
export function SelectorFields({ value, onChange, harnesses, compact }: { value: HarnessSelector; onChange: (v: HarnessSelector) => void; harnesses: HarnessInfo[]; compact?: boolean }) {
  const h = harnesses.find((x) => x.id === value.harness)
  const cq = useRuntimeCatalog()
  const picker = useMemo(() => (cq.data ? catalogToPicker(cq.data, { keep: [value.harness] }) : []), [cq.data, value.harness])
  const picked = value.model ? findPicked(picker, value) : undefined
  // 目录拉到了、当前模型又不在里面：直接显示手填框
  const [typingState, setTyping] = useState<boolean>()
  const typing = typingState ?? Boolean(cq.data && value.model && !picked)
  const aliasProvider = cq.data?.providers.find((p) => p.models.models.some((m) => m.alias === value.model))?.id
  const provider = value.provider ?? aliasProvider ?? null
  const cur = cq.data?.pairings.find((p) => p.harness === value.harness && p.provider === (value.model && !picked && !value.provider ? null : provider))
  const efforts = picked?.efforts ?? EFFORTS
  return (
    <div className={`rt-sel-wrap${compact ? ' compact' : ''}`}>
      <div className={`rt-sel${compact ? ' compact' : ''}`}>
        <HarnessPicker
          harnesses={picker}
          value={{ harness: value.harness, model: value.model, provider: value.provider, effort: value.effort }}
          onChange={(next) => {
            if (!next) return
            setTyping(false)
            onChange({ ...value, harness: next.harness, model: next.model, provider: next.provider, effort: next.effort ?? value.effort })
          }}
          allowDefault={false}
          placement="bottom-start"
          loading={(cq.loading && !cq.data) || catalogPending(cq.data)}
          className="rt-sel-picker"
          ariaLabel="Harness 与模型"
          hideEffort
        />
        {typing && (
          <span className="rt-sel-typed">
            <input className="input mono" aria-label="模型 ID" value={value.model ?? ''} placeholder="厂商模型 ID，留空用默认" autoFocus={!compact && typingState} onChange={(e) => onChange({ ...value, model: e.target.value.trim() || undefined, provider: undefined })} />
          </span>
        )}
        <SelectMenu<NonNullable<HarnessSelector['effort']> | ''> className="mono" ariaLabel="effort" value={value.effort ?? ''} placeholder={value.effort}
          onChange={effort => onChange({ ...value, effort: effort || undefined })}
          options={[{ value: '', label: 'effort 默认' }, ...efforts.map(effort => ({ value: effort, label: effort }))]} />
        <button type="button" className="btn btn-sm btn-ghost rt-sel-type" onClick={() => setTyping(!typing)}>
          {typing ? '收起' : '手填 ID'}
        </button>
      </div>
      {cq.error && <div className="rt-sel-pair is-unavailable">模型目录取不到：{cq.error.message}</div>}
      {cur && h && (
        <div className={`rt-sel-pair is-${cur.status}`}>
          {cur.status === 'unavailable' ? (
            <span>搭不上：{cur.reason}</span>
          ) : (
            <PairingPath p={cur} harness={harnessMeta(h).name} />
          )}
        </div>
      )}
    </div>
  )
}
