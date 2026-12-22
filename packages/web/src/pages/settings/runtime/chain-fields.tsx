import { ArrowUp, Plus, X } from 'lucide-react'
import type { HarnessInfo, HarnessSelector } from '@meshonal/core'
import { HarnessChip } from '../../../components/harness-chip'
import { Segmented } from '../../../components/ui'
import { backupsOf } from '../../../lib/role-executor'
import { SelectorFields } from './selector-fields'
import './chain-fields.css'

const usable = (h: HarnessInfo) => h.available && !h.override?.disabled

/** 备用执行器：从上到下是换的顺序。 */
export function BackupList({ value, onChange, harnesses, main }: { value: HarnessSelector[]; onChange: (next: HarnessSelector[]) => void; harnesses: HarnessInfo[]; /** 主选：新加的备用避开它。 */ main: string }) {
  const taken = new Set([main, ...value.map((s) => s.harness)])
  const next = harnesses.find((h) => usable(h) && !taken.has(h.id)) ?? harnesses.find((h) => usable(h) && h.id !== main)
  const swap = (i: number) => onChange(value.map((s, j) => (j === i - 1 ? value[i]! : j === i ? value[i - 1]! : s)))
  return (
    <div className="chain-list">
      {value.length > 0 && (
        <ol>
          {value.map((s, i) => (
            <li key={i}>
              <span className="chain-no num" aria-hidden>{i + 1}</span>
              <SelectorFields compact value={s} onChange={(v) => onChange(value.map((x, j) => (j === i ? v : x)))} harnesses={harnesses} />
              <span className="chain-acts">
                <button type="button" className="btn btn-sm btn-ghost btn-icon" disabled={i === 0} aria-label={`第 ${i + 1} 个备用往前排`} onClick={() => swap(i)}><ArrowUp /></button>
                <button type="button" className="btn btn-sm btn-ghost btn-icon" aria-label={`去掉第 ${i + 1} 个备用`} onClick={() => onChange(value.filter((_, j) => j !== i))}><X /></button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <button type="button" className="btn btn-sm btn-ghost chain-add" disabled={!next} title={next ? undefined : '没有别的可用执行器'} onClick={() => onChange([...value, { harness: next!.id }])}>
        <Plus aria-hidden /> 加一个备用
      </button>
    </div>
  )
}

type Backup = 'inherit' | 'own' | 'none'

/** 主选 + 用不了时换谁。space 是空间默认：没单独写备用时接在后面的就是它。 */
export function ChainFields({ value, onChange, harnesses, space }: { value: HarnessSelector; onChange: (next: HarnessSelector) => void; harnesses: HarnessInfo[]; space?: HarnessSelector }) {
  const mode: Backup = !value.fallback ? 'inherit' : value.fallback.length ? 'own' : 'none'
  const inherited = backupsOf({ ...value, fallback: undefined }, space)
  const set = (fallback: HarnessSelector[] | undefined) => onChange({ ...value, fallback })
  const pick = (next: Backup) => {
    if (next === mode) return
    if (next !== 'own') return set(next === 'none' ? [] : undefined)
    // 从现在会换的那几个开始改；空间默认也没有时，先放一个能用的
    const first = harnesses.find((h) => usable(h) && h.id !== value.harness)
    set(inherited.length ? inherited.map(({ fallback: _, ...s }) => s) : first ? [{ harness: first.id }] : [])
  }
  return (
    <div className="chain-fields">
      <SelectorFields value={value} onChange={(s) => onChange({ ...s, fallback: value.fallback })} harnesses={harnesses} />
      <div className="chain-mode">
        <span className="ov-field-label">用不了时换谁</span>
        <Segmented<Backup>
          size="sm"
          ariaLabel="用不了时换谁"
          value={mode}
          onChange={pick}
          options={[{ value: 'inherit', label: '接空间默认' }, { value: 'own', label: '自己排' }, { value: 'none', label: '不换' }]}
        />
      </div>
      {mode === 'own' ? (
        <BackupList value={value.fallback!} onChange={(f) => set(f)} harnesses={harnesses} main={value.harness} />
      ) : mode === 'none' ? (
        <p className="chain-note">它用不了时，这个角色的活会停下等你处理。</p>
      ) : inherited.length ? (
        <p className="chain-note chain-chips">{inherited.map((s, i) => <HarnessChip key={i} s={s} harnesses={harnesses} brief />)}</p>
      ) : (
        <p className="chain-note">空间默认里没有别的可换，它用不了时会停下等你处理。</p>
      )}
    </div>
  )
}
