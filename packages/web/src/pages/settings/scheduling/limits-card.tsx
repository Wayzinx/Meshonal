import { useState } from 'react'
import { Gauge, Pencil } from 'lucide-react'
import type { AgentRoleView, HarnessInfo, HarnessSelector, RuntimeConfig, RuntimeConfigPatch } from '@meshonal/core'
import { harnessNameOf } from '../../../components/harness-chip'
import { SelectMenu, toast } from '../../../components/ui'
import { SettingsCard } from '../layout.js'
import { EditorDrawer, Field, type RuntimeApi } from '../runtime/shared'
import { useRuntimeDraft } from '../runtime/use-runtime-draft'
import { backoffInput, backoffText, DEFAULTS, limitsText, parseBackoff, parseLimit, resetWaitText, spanText } from './scheduling-text'

/** 空间里真在用的执行器（默认链、各角色）加上已经设了上限的：只给这些单独设上限。 */
function inUse(cfg: RuntimeConfig, roles: AgentRoleView[]): string[] {
  const chain = (s?: HarnessSelector): string[] => (s ? [s.harness, ...(s.fallback ?? []).map((f) => f.harness)] : [])
  return [...new Set([...chain(cfg.scheduling.harness), ...roles.flatMap((r) => chain(r.effective?.harness)), ...Object.keys(cfg.scheduling.limits?.harness ?? {})])].sort()
}

/** 同时干几个、用不了时等多久：没改过的显示默认值。 */
export function LimitsCard({ rt, cfg, roles = [], harnesses, can }: { rt: RuntimeApi; cfg: RuntimeConfig; roles?: AgentRoleView[]; harnesses?: HarnessInfo[]; can: boolean }) {
  const [open, setOpen] = useState(false)
  const { limits, resetWaitMinutes, transientBackoffMs, maxSameFailure } = cfg.scheduling
  const nameOf = (id: string) => harnessNameOf(id, harnesses)
  const route = cfg.system.route?.model
  const rows: Array<[string, string, string]> = [
    ['同时在跑', `整个空间最多 ${limits?.space ?? DEFAULTS.space} 个 Agent`, '超出的排队，先轮到会卡住后面最多步骤的。你在等回复的对话不排队。'],
    ['单个执行器', limitsText(limits, nameOf), '给账号并发低的执行器设一个上限，免得被限流。'],
    ['额度用完', resetWaitText(resetWaitMinutes), '所有能用的执行器都在等额度时才等。'],
    ['限流、断线', backoffText(transientBackoffMs), '整条备用链都没接住时才重试。'],
    ['同样的失败', `第 ${maxSameFailure ?? DEFAULTS.maxSameFailure} 次就停下叫你`, '输入没变又报一样的错，再试也没用。'],
    ['新需求判档', route ? `用模型 ${route} 判` : '按规则判', '决定走哪一档流程。'],
  ]
  return (
    <SettingsCard title="并发与恢复" icon={Gauge} padded={false}
      actions={can && <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}><Pencil aria-hidden /> 编辑</button>}>
      <dl className="sch-facts">
        {rows.map(([label, value, hint]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}<span className="faint">{hint}</span></dd>
          </div>
        ))}
      </dl>
      <LimitsDrawer rt={rt} cfg={cfg} ids={inUse(cfg, roles)} nameOf={nameOf} open={open} onClose={() => setOpen(false)} />
    </SettingsCard>
  )
}

interface Draft { space: string; harness: Record<string, string>; resetWait: string; backoff: string; same: string; route: string }

const RESET_PRESETS = [0, 60, 180, 360, 720, 1440, 4320]
const draftOf = ({ scheduling: s, system }: RuntimeConfig): Draft => ({
  space: s.limits?.space ? String(s.limits.space) : '',
  harness: Object.fromEntries(Object.entries(s.limits?.harness ?? {}).map(([id, n]) => [id, String(n)])),
  resetWait: String(s.resetWaitMinutes ?? DEFAULTS.resetWaitMinutes),
  backoff: backoffInput(s.transientBackoffMs),
  same: String(s.maxSameFailure ?? DEFAULTS.maxSameFailure),
  route: system.route?.model ?? '',
})

/** 只带改过的键；和默认一样的写回空，免得以后默认值变了还锁在旧数上。 */
function patchOf(before: Draft, d: Draft): Omit<RuntimeConfigPatch, 'baseRevision' | 'reason'> {
  const scheduling: NonNullable<RuntimeConfigPatch['scheduling']> = {}
  const space = parseLimit(d.space) ?? undefined
  const own = Object.fromEntries(Object.entries(d.harness).flatMap(([id, text]) => { const n = parseLimit(text); return n ? [[id, n]] : [] }))
  if (d.space !== before.space || JSON.stringify(d.harness) !== JSON.stringify(before.harness)) {
    scheduling.limits = space || Object.keys(own).length ? { ...(space ? { space } : {}), ...(Object.keys(own).length ? { harness: own } : {}) } : null
  }
  if (d.resetWait !== before.resetWait) scheduling.resetWaitMinutes = Number(d.resetWait) === DEFAULTS.resetWaitMinutes ? null : Number(d.resetWait)
  if (d.backoff !== before.backoff) {
    const values = parseBackoff(d.backoff) as number[]
    scheduling.transientBackoffMs = values.length ? values : null
  }
  if (d.same !== before.same) scheduling.maxSameFailure = Number(d.same) === DEFAULTS.maxSameFailure ? null : Number(d.same)
  return {
    ...(Object.keys(scheduling).length ? { scheduling } : {}),
    ...(d.route !== before.route ? { system: { route: d.route ? { harness: 'native', model: d.route } : null } } : {}),
  }
}

function LimitsDrawer({ rt, cfg, ids, nameOf, open, onClose }: { rt: RuntimeApi; cfg: RuntimeConfig; ids: string[]; nameOf: (id: string) => string; open: boolean; onClose: () => void }) {
  const form = useRuntimeDraft(open, cfg, 'limits', draftOf)
  const { d, setD } = form
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }))
  const backoff = parseBackoff(d.backoff)
  const bad = parseLimit(d.space) === null || Object.values(d.harness).some((v) => parseLimit(v) === null) || typeof backoff === 'string'
  const resets = RESET_PRESETS.includes(Number(d.resetWait)) ? RESET_PRESETS : [...RESET_PRESETS, Number(d.resetWait)].sort((a, b) => a - b)
  // 判档走直连对话接口，只有 openai-chat 协议的对话模型能用
  const models = Object.entries(cfg.models).filter(([, m]) => m.kind !== 'embedding' && cfg.providers[m.provider]?.protocol === 'openai-chat').map(([id]) => id).sort()
  return (
    <EditorDrawer
      open={open}
      onClose={onClose}
      title="并发与恢复"
      canSave={!bad}
      dirty={form.dirty}
      onSave={async (reason) => {
        await rt.patch(patchOf(draftOf(cfg), d), reason, form.revision)
        toast('调度设置已更新', { body: '排队中的马上按新上限走；正在跑的不受影响。' })
      }}
      onReload={async () => form.reset(await rt.reload())}
      width={520}
    >
      <Field label="整个空间同时最多几个 Agent" hint={`1 到 64，空着用默认 ${DEFAULTS.space}`}>
        <input className={`input num${parseLimit(d.space) === null ? ' is-bad' : ''}`} inputMode="numeric" value={d.space} placeholder={String(DEFAULTS.space)} onChange={(e) => set({ space: e.target.value })} />
      </Field>
      {ids.length > 0 && (
        <div className="ov-field">
          <span className="ov-field-label">单个执行器最多几个<span className="ov-field-hint">空着不限</span></span>
          <div className="sch-limits">
            {ids.map((id) => (
              <label key={id}>
                <span className="truncate">{nameOf(id)}</span>
                <input className={`input num${parseLimit(d.harness[id] ?? '') === null ? ' is-bad' : ''}`} inputMode="numeric" value={d.harness[id] ?? ''} placeholder="不限" aria-label={`${nameOf(id)} 同时最多几个`} onChange={(e) => set({ harness: { ...d.harness, [id]: e.target.value } })} />
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="ov-field">
        <span className="ov-field-label">额度用完最多等多久</span>
        <SelectMenu ariaLabel="额度用完最多等多久" value={d.resetWait} onChange={(resetWait) => set({ resetWait })}
          options={resets.map((n) => ({ value: String(n), label: n ? `${spanText(n)}${n === DEFAULTS.resetWaitMinutes ? '（默认）' : ''}` : '不等，直接停下' }))} />
      </div>
      <Field label="限流、断线后隔几分钟再试" hint="用逗号隔开，写几个就试几次；空着不重试">
        <input className={`input num${typeof backoff === 'string' ? ' is-bad' : ''}`} value={d.backoff} placeholder="1, 3, 10" onChange={(e) => set({ backoff: e.target.value })} />
        {typeof backoff === 'string' && <span className="rt-field-err">{backoff}</span>}
      </Field>
      <div className="ov-field">
        <span className="ov-field-label">同样的失败第几次停下</span>
        <SelectMenu ariaLabel="同样的失败第几次停下" value={d.same} onChange={(same) => set({ same })}
          options={Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: `第 ${i + 1} 次${i + 1 === DEFAULTS.maxSameFailure ? '（默认）' : ''}` }))} />
      </div>
      <div className="ov-field">
        <span className="ov-field-label">新需求判档用什么<span className="ov-field-hint">只能选登记过的 OpenAI Chat 对话模型</span></span>
        <SelectMenu ariaLabel="新需求判档用什么" value={d.route} onChange={(route) => set({ route })}
          options={[{ value: '', label: '按规则判' }, ...(d.route && !models.includes(d.route) ? [{ value: d.route, label: `${d.route}（现在用不了，按规则判）` }] : []), ...models.map((id) => ({ value: id, label: id }))]} />
      </div>
    </EditorDrawer>
  )
}
