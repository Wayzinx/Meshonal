import { useState } from 'react'
import { Pencil, UserRoundCog } from 'lucide-react'
import type { AgentRoleView, HarnessInfo, HarnessSelector, RuntimeConfig, SchedulingView } from '@meshonal/core'
import { invalidate, useSource, type AsyncState } from '../../../api'
import { AgentMark } from '../../../components/agent-mark'
import { HarnessChain, harnessNameOf, type CoolingNotes } from '../../../components/harness-chip'
import { EmptyState, ErrorState, ReasonDialog, SkeletonRows, ToggleChips, toast, useStagger } from '../../../components/ui'
import { cleanSelector, followedHarness, pinnedHarness, roleDefault, SETTING_SOURCE } from '../../../lib/role-executor'
import { SettingsCard } from '../layout.js'
import { ExecutorFields } from '../runtime/executor-fields'
import { EditorDrawer, type RuntimeApi } from '../runtime/shared'
import { useRuntimeDraft } from '../runtime/use-runtime-draft'

type Records = SchedulingView['records']

/** 总管和 Lead 排前面，其余按有没有流水线在用排。 */
const rank = ({ role, usedBy }: AgentRoleView) => (role === 'steward' ? 0 : role === 'lead' ? 1 : usedBy.length ? 2 : 3)
const byRank = (a: AgentRoleView, b: AgentRoleView) => rank(a) - rank(b) || a.role.localeCompare(b.role)

function Record({ role, s, records, harnesses }: { role: string; s: HarnessSelector; records?: Records; harnesses?: HarnessInfo[] }) {
  const mine = records?.filter((r) => r.role === role) ?? []
  const own = mine.find((r) => r.harness === s.harness && r.model === s.model)
  const all = mine.map((r) => `${harnessNameOf(r.harness, harnesses)}${r.model ? ` · ${r.model}` : ''}：${r.total} 次成 ${r.ok} 次`).join('\n')
  if (!own) return null
  return <span className="num" title={all}>最近 {own.total} 次成 {own.ok} 次</span>
}

/** 每个角色用谁、来自哪一层、成绩怎么样；单独指定写回角色档案（docs/design/49 §1）。 */
export function RolesCard({ rt, cfg, roles: q, harnesses, cooling, records, can }: { rt: RuntimeApi; cfg: RuntimeConfig; roles: AsyncState<AgentRoleView[]>; harnesses?: HarnessInfo[]; cooling: CoolingNotes; records?: Records; can: boolean }) {
  const ds = useSource()
  const [editing, setEditing] = useState<{ open: boolean; role?: AgentRoleView }>({ open: false })
  const [batch, setBatch] = useState<string[]>()
  const roles = [...(q.data ?? [])].sort(byRank)
  const st = useStagger(roles.length)
  const pinned = roles.filter((r) => pinnedHarness(r) || roleDefault(cfg, r.role))

  /** 一个角色的执行器只留一处：写进档案或跟随默认，设置里旧的"角色默认"都顺手清掉。 */
  const save = async (role: AgentRoleView, next: HarnessSelector | null, reason: string, revision?: string) => {
    if (next || role.harness) await ds.saveAgentRole(role.role, { harness: next && cleanSelector(next), baseRevision: role.revision, reason })
    const system = role.role === 'lead' || role.role === 'steward' ? role.role : undefined
    const patch = { ...(system && cfg.system[system] ? { system: { [system]: null } } : {}), ...(cfg.roles[role.role] ? { roles: { [role.role]: null } } : {}) }
    return Object.keys(patch).length ? (await rt.patch(patch, reason, revision)).revision : revision
  }

  return (
    <SettingsCard
      title="各角色用谁"
      icon={UserRoundCog}
      badge={q.data && <span className="faint num">{pinned.length ? `${pinned.length} 个单独指定` : '全部跟随默认'}</span>}
      actions={can && cfg.scheduling.harness && pinned.length > 1 && <button type="button" className="btn btn-sm" onClick={() => setBatch([])}>批量改为跟随默认</button>}
      padded={false}
    >
      {q.error && !q.data ? <ErrorState error={q.error} onRetry={q.reload} compact />
        : !q.data ? <SkeletonRows rows={6} />
        : !roles.length ? <EmptyState compact title="还没有角色" body="先在“角色”里建一个，这里会列出它用哪个执行器。" />
        : (
          <ul className="sch-roles">
            {roles.map((r, i) => {
              const sx = st(i)
              return (
                <li key={r.role} className={sx.className} style={sx.style}>
                  <span className="sch-role">
                    <AgentMark state="idle" role={r.role} size={24} />
                    <span className="truncate">{r.title}</span>
                    <span className="faint mono truncate">{r.role}</span>
                  </span>
                  {r.effective ? <HarnessChain s={r.effective.harness} harnesses={harnesses} cooling={cooling} /> : <span className="sch-missing">没有执行器，跑到它会报错</span>}
                  <span className="sch-record">
                    {r.effective && <Record role={r.role} s={r.effective.harness} records={records} harnesses={harnesses} />}
                    {r.effective && <span className="faint">{pinned.includes(r) ? '单独指定' : r.effective.source === 'space-default' ? '跟随默认' : SETTING_SOURCE[r.effective.source]}</span>}
                  </span>
                  {can && harnesses && (
                    <button type="button" className="btn btn-sm btn-ghost" aria-label={`改 ${r.title} 用的执行器`} onClick={() => setEditing({ open: true, role: r })}><Pencil aria-hidden /> 改</button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      {editing.role && harnesses && (
        <RoleDrawer key={editing.role.role} role={editing.role} rt={rt} cfg={cfg} harnesses={harnesses} open={editing.open} onClose={() => setEditing((x) => ({ ...x, open: false }))}
          onSave={async (next, reason, revision) => { await save(editing.role!, next, reason, revision); invalidate() }} />
      )}
      <ReasonDialog
        open={Boolean(batch)}
        onClose={() => setBatch(undefined)}
        title="批量改为跟随默认"
        description="选中的角色清掉自己的执行器，改用空间默认。之后只改默认执行器这一处，它们就一起变。"
        confirmLabel={batch?.length ? `改 ${batch.length} 个` : '先选角色'}
        onSubmit={async (reason) => {
          if (!batch?.length) throw new Error('还没选角色')
          let revision: string | undefined
          for (const role of pinned.filter((r) => batch.includes(r.role))) revision = await save(role, null, reason, revision)
          invalidate()
          toast(`${batch.length} 个角色改为跟随默认`)
        }}
      >
        <ToggleChips ariaLabel="改为跟随默认的角色" options={pinned.map((r) => ({ id: r.role, label: r.title, title: r.role }))} value={batch ?? []} onChange={setBatch} />
        <button type="button" className="btn btn-xs btn-ghost sch-all" onClick={() => setBatch(batch?.length === pinned.length ? [] : pinned.map((r) => r.role))}>{batch?.length === pinned.length ? '全不选' : '全选'}</button>
      </ReasonDialog>
    </SettingsCard>
  )
}

function RoleDrawer({ role, rt, cfg, harnesses, open, onClose, onSave }: { role: AgentRoleView; rt: RuntimeApi; cfg: RuntimeConfig; harnesses: HarnessInfo[]; open: boolean; onClose: () => void; onSave: (next: HarnessSelector | null, reason: string, revision: string) => Promise<void> }) {
  const pinned = pinnedHarness(role)
  const form = useRuntimeDraft(open, cfg, role.role, (): { own: boolean; sel: HarnessSelector } => ({
    own: Boolean(pinned), sel: structuredClone(pinned ?? role.effective?.harness ?? { harness: harnesses.find((h) => h.available && !h.override?.disabled)?.id ?? '' }),
  }))
  const { d, setD } = form
  const nodes = role.usedBy.filter((u) => u.harness)
  return (
    <EditorDrawer
      open={open}
      onClose={onClose}
      title={`${role.title}用谁`}
      description={role.description}
      canSave={!d.own || Boolean(d.sel.harness)}
      dirty={form.dirty}
      onSave={async (reason) => {
        await onSave(d.own ? d.sel : null, reason, form.revision)
        toast(`${role.title}用的执行器已更新`, { body: '新开的节点马上用新设置；正在跑的不受影响。' })
      }}
      onReload={async () => { form.reset(await rt.reload()); onClose() }}
      width={560}
    >
      <ExecutorFields name="sch-own" own={d.own} harness={d.sel} follows={followedHarness(cfg, role)} cfg={cfg} harnesses={harnesses}
        onOwn={(own) => setD((x) => ({ ...x, own }))} onHarness={(sel) => setD((x) => ({ ...x, sel }))} />
      {nodes.length > 0 && <p className="sch-note">{nodes.length} 个流水线节点自己写了执行器，不受这里影响：{nodes.map((u) => `${u.workflowTitle ?? u.workflowId}/${u.nodeId}`).join('、')}</p>}
    </EditorDrawer>
  )
}
