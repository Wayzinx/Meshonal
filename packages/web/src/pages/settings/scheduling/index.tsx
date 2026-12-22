import { useMemo } from 'react'
import type { AgentRoleView } from '@meshonal/core'
import { useAsync, type AsyncState } from '../../../api'
import { ErrorState, SkeletonRows } from '../../../components/ui'
import type { CoolingNotes } from '../../../components/harness-chip'
import { fmtUpcoming } from '../../../lib/format'
import { useLiveReload } from '../../../lib/use-live-reload'
import { ReadOnlyNote, useAccess } from '../access'
import { StewardEditNote } from '../ask-steward'
import { SettingsStack } from '../layout.js'
import { useRuntime } from '../runtime/shared'
import { DefaultCard } from './default-card'
import { LimitsCard } from './limits-card'
import { LiveCard } from './live-card'
import { RolesCard } from './roles-card'
import './scheduling.css'

/** 调度（docs/design/49 §6）：谁来干、同时干几个、用不了怎么办，以及此刻在跑和在排队的。 */
export function SchedulingTab({ roles }: { roles: AsyncState<AgentRoleView[]> }) {
  const access = useAccess('owner', '改默认执行器、各角色用谁和并发上限')
  const rt = useRuntime()
  const hs = useAsync((ds) => ds.harnesses(), [])
  const harnesses = hs.data
  const live = useAsync((ds) => ds.scheduling(), [])
  useLiveReload(live.reload, true)
  const cooling = useMemo<CoolingNotes>(() => new Map((live.data?.harnesses ?? []).flatMap(({ harness, cooling: c }) =>
    c ? [[harness, `${c.kind}，${fmtUpcoming(c.until)} ${c.vendorReset ? '恢复' : '再试'}`] as const] : [])), [live.data])
  return (
    <SettingsStack>
      <ReadOnlyNote why={access.why} block />
      <LiveCard q={live} harnesses={harnesses} />
      {hs.error && !harnesses && <div className="card"><ErrorState error={hs.error} onRetry={hs.reload} compact /></div>}
      {rt.error && !rt.cfg ? (
        <div className="card"><ErrorState error={rt.error} onRetry={rt.reload} compact /></div>
      ) : !rt.cfg ? (
        <div className="card"><SkeletonRows rows={8} /></div>
      ) : (
        <>
          <DefaultCard rt={rt} cfg={rt.cfg} harnesses={harnesses} cooling={cooling} can={access.ok} />
          <RolesCard rt={rt} cfg={rt.cfg} roles={roles} harnesses={harnesses} cooling={cooling} records={live.data?.records} can={access.ok} />
          <LimitsCard rt={rt} cfg={rt.cfg} roles={roles.data} harnesses={harnesses} can={access.ok} />
          <StewardEditNote what="调度" ask="帮我改一下调度设置：" text="拿不准怎么配？告诉总管你手上有哪些账号、哪些活最要紧，它会出一份变更提案，你确认后生效。" />
        </>
      )}
    </SettingsStack>
  )
}
