import { useRef, useState } from 'react'
import { Eye, EyeOff, MoreHorizontal, Pencil, Plus, ServerOff, Settings2, Trash2 } from 'lucide-react'
import type { HarnessInfo, RuntimeTestResult } from '@meshonal/core'
import { useAsync } from '../../api'
import { EmptyState, ErrorState, Menu, ReasonDialog, Segmented, Skeleton, toast, useFlashRows, useStagger } from '../../components/ui'
import { DeviceRuntime } from './runtime/device-runtime.js'
import { StewardEditNote } from './ask-steward'
import { DownGroup, HarnessListHead, HarnessRow } from './harness-list'
import { AgentSetupActions, InstallProgress, useAgentSetup } from './agent-setup'
import { harnessMeta, isTestOnly } from '../../lib/harness-meta'
import { CustomHarnessDrawer, OverrideDrawer } from './runtime/harness-edit'
import { ModelsCard } from './runtime/models'
import { PairingMatrix } from './runtime/pairing-matrix'
import { ProvidersCard } from './runtime/providers'
import { RoutingCard } from './runtime/routing'
import { TestButton, TestOutcome, useRuntime, type RuntimeApi } from './runtime/shared'
import { ReadOnlyNote, useAccess } from './access'
import './models.css'
import './runtime/runtime.css'

type Filter = 'all' | 'available' | 'unavailable'

function HarnessSkeleton() {
  return (
    <ul className="card hx-list">
      {[0, 1, 2].map((i) => (
        <li key={i} className="hx-row">
          <div className="hx-main hx-skel">
            <Skeleton w={30} h={30} r={8} />
            <Skeleton w="40%" h={12} />
            <Skeleton w="70%" h={10} />
          </div>
        </li>
      ))}
    </ul>
  )
}

/** 行上的操作：测试（探测 / ACP 握手）+ 菜单（内置：设置、隐藏；自加的：编辑、删除）。不可用的内置 Harness 直接给「隐藏」，已隐藏的给「取消隐藏」。 */
function HarnessActions({ h, rt, onResult, onSettings, onEdit, onRemove }: { h: HarnessInfo; rt: RuntimeApi; onResult: (r: RuntimeTestResult | undefined) => void; onSettings: () => void; onEdit: () => void; onRemove: () => void }) {
  const btn = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [toggling, setToggling] = useState(false)
  const disabled = Boolean(h.override?.disabled)
  const builtin = !h.custom && h.source !== 'plugin'
  return (
    <>
      {!disabled && <TestButton target={{ kind: 'harness', id: h.id }} onResult={onResult} ghost />}
      {rt.cfg && builtin && (disabled || !h.available) && (
        <button type="button" className="btn btn-sm btn-ghost btn-icon" aria-label={disabled ? `取消隐藏 ${h.displayName}` : `隐藏 ${h.displayName}`} title={disabled ? '取消隐藏' : '隐藏：内置的不能删除，隐藏后不进路由和选择器'} onClick={() => setToggling(true)}>
          {disabled ? <Eye aria-hidden /> : <EyeOff aria-hidden />}
        </button>
      )}
      {rt.cfg && (h.custom || builtin) && (
        <>
          <button ref={btn} type="button" className="btn btn-sm btn-ghost btn-icon" aria-label={`${h.displayName} 的更多操作`} onClick={() => setOpen(true)}>
            <MoreHorizontal />
          </button>
          <Menu
            open={open}
            onClose={() => setOpen(false)}
            anchor={btn}
            placement="bottom-end"
            items={
              h.custom
                ? [
                    { id: 'edit', label: '编辑', icon: Pencil, onSelect: onEdit },
                    { id: 'del', label: '删除', icon: Trash2, danger: true, separator: true, onSelect: onRemove },
                  ]
                : [
                    { id: 'set', label: '可执行文件与环境变量', icon: Settings2, onSelect: onSettings },
                    { id: 'toggle', label: disabled ? '在本空间取消隐藏' : '在本空间隐藏', icon: disabled ? Eye : EyeOff, separator: true, danger: !disabled, onSelect: () => setToggling(true) },
                  ]
            }
          />
          <ReasonDialog
            open={toggling}
            onClose={() => setToggling(false)}
            risk={disabled ? 'write' : 'dangerous'}
            title={disabled ? `取消隐藏 ${h.displayName}` : `在本空间隐藏 ${h.displayName}`}
            description={
              disabled
                ? '取消隐藏后路由和探测都能看到它。'
                : h.roles.length
                  ? `还有角色在用它：${h.roles.join('、')}。先把这些角色改到别的 Harness，否则保存会被拒绝。`
                  : '隐藏后路由、选择器和探测都看不到它，内置的 Harness 不能删除，隐藏就是移出列表；正在跑的节点不受影响。'
            }
            confirmLabel={disabled ? '取消隐藏' : '隐藏'}
            onSubmit={async (reason) => {
              const o = { ...rt.cfg!.harnessOverrides[h.id] }
              if (disabled) delete o.disabled
              else o.disabled = true
              await rt.patch({ harnessOverrides: { [h.id]: Object.keys(o).length ? o : null } }, reason)
              toast(disabled ? `${h.displayName} 已取消隐藏` : `${h.displayName} 已在本空间隐藏`)
            }}
          />
        </>
      )}
    </>
  )
}

export function RuntimeTab() {
  return <DeviceRuntime hubSettings={<HubSettings />} />
}

function HubSettings() {
  const access = useAccess('owner', '改模型、Harness 和路由，以及测试连通性')
  const hq = useAsync((ds) => ds.harnesses(), [])
  const mq = useAsync((ds) => ds.models(), [])
  const rt = useRuntime()
  const [filter, setFilter] = useState<Filter>('all')
  const [results, setResults] = useState<Record<string, RuntimeTestResult | undefined>>({})
  const [override, setOverride] = useState<{ open: boolean; h?: HarnessInfo }>({ open: false })
  const [custom, setCustom] = useState<{ open: boolean; editing?: string }>({ open: false })
  const [removing, setRemoving] = useState<HarnessInfo>()
  const [downOpen, setDownOpen] = useState(false)
  const setup = useAgentSetup(() => hq.reload())

  // 测试替身不进列表；真有角色指到它时才露出来，免得配置看不见
  const hs = hq.data?.filter((h) => !isTestOnly(h) || h.roles.length > 0)
  const shown = hs?.filter((h) => filter === 'all' || (filter === 'available' ? h.available : !h.available)) ?? []
  const downCount = hs?.filter((h) => !h.available && !h.override?.disabled).length ?? 0
  const [hiddenOpen, setHiddenOpen] = useState(false)
  const st = useStagger(shown.length)
  const flash = useFlashRows(shown.map((h) => h.id))
  // 「全部」里不可用的折成一组；只看不可用时直接平铺
  const up = filter === 'unavailable' ? [] : shown.filter((h) => h.available && !h.override?.disabled)
  const down = shown.filter((h) => !h.available && !h.override?.disabled)
  const hidden = shown.filter((h) => h.override?.disabled)
  const row = (h: HarnessInfo, i: number) => {
    const sx = st(i)
    const agent = setup.byHarness.get(h.id)
    const job = agent?.job
    const state = job?.status === 'running' ? 'installing' : agent?.state
    // 没装、装着、没登录时，安装 / 登录按钮就是状态本身；已就绪的只在操作里留个钥匙
    const setupActions = agent && setup.view && access.ok && !h.override?.disabled ? (
      <AgentSetupActions
        info={agent}
        machine={`本机（${setup.view.machine.name}）`}
        onInstall={(reason) => setup.install(h.id, reason)}
        onChanged={() => { void setup.reload(); hq.reload() }}
      />
    ) : undefined
    const inStatus = state === 'missing' || state === 'installing' || state === 'needs_login' || state === 'auth_unknown'
    return (
      <HarnessRow
        key={h.id}
        h={h}
        setup={state}
        status={inStatus ? setupActions : undefined}
        below={(results[h.id] || job) && (
          <div className={['hx-below', sx.className, flash(h.id)].filter(Boolean).join(' ')}>
            {job && <InstallProgress job={job} />}
            {results[h.id] && <TestOutcome r={results[h.id]!} />}
          </div>
        )}
        actions={
          access.ok && (
            <>
            {!inStatus && setupActions}
            <HarnessActions
              h={h}
              rt={rt}
              onResult={(r) => setResults((m) => ({ ...m, [h.id]: r }))}
              onSettings={() => setOverride({ open: true, h })}
              onEdit={() => setCustom({ open: true, editing: h.id })}
              onRemove={() => setRemoving(h)}
            />
            </>
          )
        }
      />
    )
  }

  return (
    <>
      <ReadOnlyNote why={access.why} block />
      <section className="settings-section">
        <div className="section-head">
          <h2 className="section-title">Harness</h2>
          {hs && <span className="faint num">{hs.length}</span>}
          <span className="spacer" />
          <Segmented<Filter>
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'available', label: '可用' },
              { value: 'unavailable', label: '不可用', count: downCount || undefined },
            ]}
            size="sm"
            ariaLabel="按可用性筛选"
          />
          {rt.cfg && access.ok && (
            <button type="button" className="btn btn-sm" onClick={() => setCustom({ open: true })}>
              <Plus aria-hidden /> 添加 Harness
            </button>
          )}
        </div>
        {hq.error && !hs ? (
          <div className="card">
            <ErrorState error={hq.error} onRetry={hq.reload} />
          </div>
        ) : !hs ? (
          <HarnessSkeleton />
        ) : shown.length === 0 ? (
          <div className="card">
            <EmptyState
              compact
              icon={ServerOff}
              title={filter === 'unavailable' ? '所有 Harness 都可用' : '没有符合条件的 Harness'}
              body={filter === 'unavailable' ? '每个 Harness 都能正常调起。' : '接入一个支持 ACP 的 agent，或一个声明式 CLI。'}
              action={filter !== 'all' ? <button type="button" className="btn btn-sm" onClick={() => setFilter('all')}>看全部</button> : rt.cfg && access.ok ? <button type="button" className="btn btn-sm btn-primary" onClick={() => setCustom({ open: true })}>添加 Harness</button> : undefined}
            />
          </div>
        ) : (
          <ul className="card hx-list">
            <HarnessListHead />
            {up.map(row)}
            {filter === 'unavailable'
              ? down.map((h, i) => row(h, i))
              : down.length > 0 && (
                  <DownGroup count={down.length} names={down.map((h) => harnessMeta(h).name)} open={downOpen} onToggle={() => setDownOpen((x) => !x)}>
                    {down.map((h, i) => row(h, up.length + i))}
                  </DownGroup>
                )}
            {hidden.length > 0 && (
              <DownGroup label={`已隐藏 ${hidden.length} 个`} hint="不进路由和选择器，可以取消隐藏" count={hidden.length} names={hidden.map((h) => harnessMeta(h).name)} open={hiddenOpen} onToggle={() => setHiddenOpen((x) => !x)}>
                {hidden.map((h, i) => row(h, up.length + down.length + i))}
              </DownGroup>
            )}
          </ul>
        )}
      </section>

      {rt.cfg && (
        <section className="settings-section">
          <PairingMatrix rt={rt} harnesses={hs} models={mq.data} />
        </section>
      )}

      {rt.error && !rt.cfg ? (
        <section className="settings-section">
          <div className="card">
            <ErrorState error={rt.error} onRetry={rt.reload} />
          </div>
        </section>
      ) : rt.cfg ? (
        <>
          <section className="settings-section">
            <RoutingCard rt={rt} harnesses={hs ?? []} />
          </section>
          <section className="settings-section">
            <ProvidersCard rt={rt} />
          </section>
        </>
      ) : null}

      <section className="settings-section">
        <ModelsCard rt={rt} models={mq.data} error={mq.error} reload={mq.reload} />
        <StewardEditNote what="Harness 和模型" ask="帮我改一下运行环境：" text="不确定该怎么配？告诉总管你想用哪家模型、哪个 agent，它会出一份变更提案，你确认后生效。" />
      </section>

      {rt.cfg && (
        <>
          <OverrideDrawer rt={rt} h={override.h} open={override.open} onClose={() => setOverride((x) => ({ ...x, open: false }))} />
          <CustomHarnessDrawer rt={rt} editing={custom.editing} open={custom.open} onClose={() => setCustom((x) => ({ ...x, open: false }))} />
        </>
      )}
      <ReasonDialog
        open={Boolean(removing)}
        onClose={() => setRemoving(undefined)}
        risk="dangerous"
        title={`删除 Harness ${removing?.id ?? ''}`}
        description={removing?.roles.length ? `还有角色在用它：${removing.roles.join('、')}。先把这些角色改到别的 Harness，否则保存会被拒绝。` : '删除后路由里不能再选它；agent 本身不会被卸载。'}
        confirmLabel="删除"
        onSubmit={async (reason) => {
          await rt.patch({ harnesses: { [removing!.id]: null } }, reason)
          toast(`已删除 Harness ${removing!.id}`)
        }}
      />
    </>
  )
}
