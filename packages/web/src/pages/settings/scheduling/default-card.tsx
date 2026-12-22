import { useState } from 'react'
import { Cpu, Pencil } from 'lucide-react'
import type { HarnessInfo, HarnessSelector, RuntimeConfig, SchedulingConfig } from '@meshonal/core'
import { HarnessChain, type CoolingNotes } from '../../../components/harness-chip'
import { Segmented, toast } from '../../../components/ui'
import { cleanSelector } from '../../../lib/role-executor'
import { SettingsCard } from '../layout.js'
import { BackupList } from '../runtime/chain-fields'
import { SelectorFields } from '../runtime/selector-fields'
import { EditorDrawer, Field, type RuntimeApi } from '../runtime/shared'
import { useRuntimeDraft } from '../runtime/use-runtime-draft'
import { STRATEGY } from './scheduling-text'

type Strategy = NonNullable<SchedulingConfig['strategy']>

/** 空间默认执行器：没单独指定的角色都用它，用不了时按顺序往后换。 */
export function DefaultCard({ rt, cfg, harnesses, cooling, can }: { rt: RuntimeApi; cfg: RuntimeConfig; harnesses?: HarnessInfo[]; cooling: CoolingNotes; can: boolean }) {
  const [open, setOpen] = useState(false)
  const { harness, strategy = 'auto' } = cfg.scheduling
  const edit = can && harnesses && (
    <button type="button" className={`btn btn-sm${harness ? '' : ' btn-primary'}`} onClick={() => setOpen(true)}>
      {harness ? <><Pencil aria-hidden /> 编辑</> : '选一个默认执行器'}
    </button>
  )
  return (
    <SettingsCard title="默认执行器" icon={Cpu} actions={harness && edit}>
      {harness ? (
        <div className="sch-default">
          <HarnessChain s={harness} harnesses={harnesses} cooling={cooling} />
          <p className="sch-note"><b>{STRATEGY[strategy].label}</b>：{STRATEGY[strategy].hint}</p>
        </div>
      ) : (
        <div className="sch-unset">
          <p>还没选。没单独指定的角色现在各用各的内置建议；没排备用的，执行器一出问题就停下。</p>
          {edit}
        </div>
      )}
      {harnesses && <DefaultDrawer rt={rt} cfg={cfg} harnesses={harnesses} open={open} onClose={() => setOpen(false)} />}
    </SettingsCard>
  )
}

function DefaultDrawer({ rt, cfg, harnesses, open, onClose }: { rt: RuntimeApi; cfg: RuntimeConfig; harnesses: HarnessInfo[]; open: boolean; onClose: () => void }) {
  const form = useRuntimeDraft(open, cfg, 'default', ({ scheduling }): { sel: HarnessSelector; strategy: Strategy } => ({
    sel: structuredClone(scheduling.harness ?? { harness: harnesses.find((h) => h.available && !h.override?.disabled)?.id ?? '' }),
    strategy: scheduling.strategy ?? 'auto',
  }))
  const { d, setD } = form
  const setSel = (sel: HarnessSelector) => setD((x) => ({ ...x, sel }))
  const backups = d.sel.fallback ?? []
  return (
    <EditorDrawer
      open={open}
      onClose={onClose}
      title="默认执行器"
      description="没单独指定执行器的角色都用它；单独指定了、但没写备用的，用不了时也按这里的顺序换。"
      canSave={Boolean(d.sel.harness)}
      dirty={form.dirty || !cfg.scheduling.harness}
      onSave={async (reason) => {
        const harness = cleanSelector({ ...d.sel, fallback: backups.length ? backups : undefined })
        await rt.patch({ scheduling: { harness, strategy: d.strategy } }, reason, form.revision)
        toast('默认执行器已更新', { body: '新开的节点马上用新设置；正在跑的不受影响。' })
      }}
      onReload={async () => form.reset(await rt.reload())}
      width={560}
    >
      <Field label="主选" req hint="执行器 · 模型 · 推理强度">
        <SelectorFields value={d.sel} onChange={(sel) => setSel({ ...sel, fallback: d.sel.fallback })} harnesses={harnesses} />
      </Field>
      <div className="ov-field">
        <span className="ov-field-label">备用<span className="ov-field-hint">主选用不了时，从上到下换</span></span>
        <BackupList value={backups} onChange={(fallback) => setSel({ ...d.sel, fallback })} harnesses={harnesses} main={d.sel.harness} />
      </div>
      <div className="ov-field">
        <span className="ov-field-label">怎么挑</span>
        <Segmented<Strategy> ariaLabel="怎么挑" value={d.strategy} onChange={(strategy) => setD((x) => ({ ...x, strategy }))}
          options={[{ value: 'auto', label: STRATEGY.auto.label }, { value: 'ordered', label: STRATEGY.ordered.label }]} />
        <p className="sch-note">{STRATEGY[d.strategy].hint}</p>
      </div>
    </EditorDrawer>
  )
}
