import { useState } from 'react'
import { Archive, ArrowUpRight, Ban, CalendarClock, ChevronDown, Play, Plus } from 'lucide-react'
import type { RequirementDetailWithGoal, RequirementUpdateRequest } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { LinkEditor } from '../../components/requirement-create/links'
import { DuePicker } from '../../components/requirement-create/tags'
import { fmtDue } from '../../components/requirement-create/draft'
import { TierGlyph, TIER_LABEL } from '../../components/tier-glyph'
import { Avatar, AvatarStack, Skeleton, StatusBadge, toast, vtName } from '../../components/ui'
import { fmtCost, fmtDateTime, fmtRelative, fmtTokens, totalTokens } from '../../lib/format'
import { Link } from '../../lib/router'
import { reqStatusMeta } from '../../lib/status'
import { DeliveryButton } from '../../components/delivery-button'
import { RequirementActions } from './header-actions'
import { FactButton, InlineText } from './header-edit'
import { cancelledRunOf } from './termination'
import './header.css'

const LINK_LABEL: Record<string, string> = { meego: 'Meego', feishu: '飞书', github: 'GitHub', jira: 'Jira', url: '链接' }
type Field = 'title' | 'description' | 'owner' | 'dueAt' | 'links'
const FIELD_LABEL: Record<Field, string> = { title: '标题', description: '描述', owner: '负责人', dueAt: '截止时间', links: '关联链接' }
/** 运行被人工终止后主流程停在取消，展示上叫"已终止"：停下是人的决定，下一步是重新启动。 */
const TERMINATED = { label: '已终止', tone: 'skipped' as const, icon: Ban, hint: '最近一次运行被人工终止，可以重新启动' }

/**
 * 需求页头：一行标题和主要操作，一行事实（负责人、截止、链接、用量、描述开关）。进度与结论在下面的 OutcomeBar。
 * 标题 / 描述 / 负责人 / 截止时间 / 链接就地编辑（PATCH，原因自动写"在需求页修改 X"），改完提示可撤销；
 * 右侧"⋯"归档 / 恢复 / 删除（只有没有运行记录的才能删）。
 */
export function RequirementHeader({ id, detail: r, mainRunId, onChanged }: { id: string; detail?: RequirementDetailWithGoal; mainRunId?: string; onChanged: () => void }) {
  const ds = useSource()
  const space = useAsync((s) => s.space(), [])
  const members = space.data?.members ?? []
  // 没启动过的需求先看描述；跑起来之后描述是背景，默认收起，把首屏留给进度和产物
  const [descOpen, setDescOpen] = useState<boolean>()

  const save = async (field: Field, patch: Omit<RequirementUpdateRequest, 'reason'>, undoPatch: Omit<RequirementUpdateRequest, 'reason'>) => {
    await ds.updateRequirement(id, { ...patch, reason: `在需求页修改${FIELD_LABEL[field]}` })
    onChanged()
    invalidate()
    toast(`已更新${FIELD_LABEL[field]}`, { undo: () => ds.updateRequirement(id, { ...undoPatch, reason: `撤销修改${FIELD_LABEL[field]}` }).then(() => (onChanged(), invalidate())) })
  }
  const failed = (what: string) => (e: Error) => { toast(what, { tone: 'failed', body: e.message }) }
  const nameOf = (m?: string) => members.find((x) => x.id === m)?.name ?? m
  const showDesc = r && (descOpen ?? r.outcome.flow === 'none')
  const editable = r && r.status !== 'delivered' && r.status !== 'archived'

  return (
    <>
      {r?.status === 'archived' && (
        <div className="rh-archived">
          <Archive aria-hidden />
          这个需求已归档{r.archivedAt ? `（${fmtRelative(r.archivedAt)}）` : ''}，不会再启动运行。
          <button type="button" className="btn btn-sm" onClick={() => void ds.restoreRequirement(id, '在需求页恢复').then(() => (onChanged(), invalidate(), toast(`已恢复 ${id}`)))}>
            恢复
          </button>
        </div>
      )}
      <div className="rh-top">
        <h1 className="req-h1 rh-h1" style={{ viewTransitionName: vtName('req', id) }}>
          {r ? <InlineText label="标题" value={r.title} onSave={(title) => save('title', { title }, { title: r.title })} className="rh-title" /> : <Skeleton w={320} h={24} />}
        </h1>
        {r ? <StatusBadge meta={cancelledRunOf(r) ? TERMINATED : reqStatusMeta(r)} /> : <Skeleton w={56} h={20} r={10} />}
        <span className="spacer" />
        {r?.members && <AvatarStack names={r.members} />}
        <DeliveryButton runId={mainRunId} />
        {mainRunId && (
          <Link to={`/run/${mainRunId}`} className="btn btn-sm">
            <Play />
            主流程运行
          </Link>
        )}
        {r && <RequirementActions r={r} onChanged={onChanged} />}
      </div>
      <div className="req-facts">
        <span className="req-fact mono" title={r ? `创建于 ${fmtDateTime(r.createdAt)}，更新于 ${fmtDateTime(r.updatedAt)}` : undefined}>{id}</span>
        {r ? (
          <>
            {r.tier && (
              <span className="req-fact" title={TIER_LABEL[r.tier].hint}>
                <TierGlyph tier={r.tier} size={14} label={false} />
                {TIER_LABEL[r.tier].title}
              </span>
            )}
            <FactButton
              label="负责人"
              pop={(close) => (
                <div className="rc-check-list">
                  {members.map((m) => (
                    <button key={m.id} type="button" className={`rh-person pressable${m.id === r.owner ? ' on' : ''}`} onClick={() => (close(), m.id !== r.owner && void save('owner', { owner: m.id }, { owner: r.owner ?? '' }).catch(failed('负责人没改成')))}>
                      <Avatar name={m.name} id={m.id} size={18} />
                      <span className="truncate">{m.name}</span>
                      <span className="faint">{m.duties?.join(' / ')}</span>
                    </button>
                  ))}
                  {!members.length && <p className="rc-pop-empty">空间里还没有成员。</p>}
                </div>
              )}
            >
              {r.owner ? <Avatar name={nameOf(r.owner)!} id={r.owner} size={16} /> : null}
              {r.owner ? nameOf(r.owner) : '指定负责人'}
            </FactButton>
            <FactButton label="截止时间" pop={(close) => <DuePicker value={r.dueAt} onPick={(v) => (close(), void save('dueAt', { dueAt: v ?? null }, { dueAt: r.dueAt ?? null }).catch(failed('截止时间没改成')))} />}>
              <CalendarClock />
              {r.dueAt ? <span className={Date.parse(r.dueAt) < Date.now() ? 'rh-overdue' : undefined}>截止 {fmtDue(r.dueAt)}</span> : '设截止时间'}
            </FactButton>
            {r.links.map((l) => (
              <a key={l.url} className="req-fact rh-link" href={l.url} target="_blank" rel="noreferrer" title={l.title ?? l.url}>
                <ArrowUpRight aria-hidden />
                <span className="truncate">{l.title ?? LINK_LABEL[l.type] ?? l.type}</span>
              </a>
            ))}
            <FactButton label="关联链接" width={340} pop={() => <LinkEditor value={r.links} onChange={(links) => void save('links', { links }, { links: r.links }).catch(failed('链接没保存上'))} />}>
              <Plus />
              {r.links.length ? '链接' : '关联链接'}
            </FactButton>
            <span className="req-fact" title={`全部 ${r.runs.length} 次运行（含 Lead 回合、临时任务）的合计`}>
              <span className="mono">{fmtTokens(totalTokens(r.usage))}</span> Token
              {r.usage.costUsd ? <span className="mono">· {fmtCost(r.usage.costUsd)}</span> : null}
            </span>
            {(r.description || editable) && (
              <button type="button" className="req-fact rh-fact-btn rh-desc-toggle" aria-expanded={showDesc} onClick={() => setDescOpen(!showDesc)}>
                {r.description ? '描述' : '补充描述'}
                <ChevronDown aria-hidden />
              </button>
            )}
          </>
        ) : (
          <Skeleton w={420} h={12} />
        )}
      </div>
      {showDesc && (r.description || editable) && (
        <div className="rh-desc">
          <InlineText
            label="描述"
            multiline
            value={r.description ?? ''}
            placeholder="添加背景、目标和验收标准"
            onSave={(description) => save('description', { description }, { description: r.description ?? '' })}
            view={r.description ? <span className="rh-desc-text">{r.description}</span> : undefined}
          />
        </div>
      )}
    </>
  )
}
