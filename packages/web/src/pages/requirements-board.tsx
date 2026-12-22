import type { CSSProperties } from 'react'
import { CircleCheck, Laptop } from 'lucide-react'
import { useAsync, type DataSource } from '../api'
import { AgentIcon } from '../components/steward/talk-picker'
import { EmptyState, ErrorState, SkeletonRows, StatusDot, useFlashRows } from '../components/ui'
import { fmtDateTime, fmtRelative, summaryLine } from '../lib/format'
import { Link } from '../lib/router'
import { toneVar } from '../lib/status'
import { useLiveReload } from '../lib/use-live-reload'
import { BOARD_COLUMNS, boardCards, isActiveRun, type BoardCard } from './requirements-board-model'
import './requirements-board.css'

async function loadBoard(ds: DataSource): Promise<BoardCard[]> {
  const [project, runs, threads, devices] = await Promise.all([
    ds.project(),
    ds.runs(),
    // 对话和设备名只是补充：读不到时看板照常，机器显示编号
    ds.stewardThreads().catch(() => []),
    ds.devices().catch(() => undefined),
  ])
  const sessions = await Promise.all(runs.filter(isActiveRun).map(async (run) => [run.runId, await ds.runSessions(run.runId)] as const))
  return boardCards({
    needs: project.needs ?? [], requirements: project.requirements, runs, sessions: Object.fromEntries(sessions), threads,
    devices: Object.fromEntries((devices?.devices ?? []).map((d) => [d.nodeId, d.displayName ?? d.nodeId])),
  })
}

/** 需求页的看板视图：此刻有哪些事在等人、在执行、在排队、等验收。列由真实状态决定，不能手动拖。 */
export function RequirementsBoard({ matches }: { matches: (card: BoardCard) => boolean }) {
  const q = useAsync(loadBoard, [])
  useLiveReload(q.reload, Boolean(q.data?.some((card) => card.live)))
  const flash = useFlashRows((q.data ?? []).map((card) => card.id))
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={q.reload} />
  const cards = q.data?.filter(matches)
  if (cards?.length === 0)
    return <div className="card"><EmptyState icon={CircleCheck} title="现在没有进行中的事" body="有运行在跑、在排队、在等人或等验收时，会出现在这里。" stewardAsk="接下来可以开始做哪个需求？" /></div>
  return (
    <div className="board">
      {BOARD_COLUMNS.map((column) => {
        const list = cards?.filter((card) => card.column === column.id)
        return (
          <section key={column.id} className="board-col" aria-label={column.label}>
            <header className="board-col-head">
              <StatusDot tone={column.tone} />
              <h2>{column.label}</h2>
              {list && <span className="num faint">{list.length}</span>}
            </header>
            {!list ? <SkeletonRows rows={2} gap={28} /> : list.length ? (
              <ul className="board-list">
                {list.map((card) => <Card key={card.id} card={card} className={flash(card.id)} />)}
              </ul>
            ) : <p className="board-empty">{column.empty}</p>}
          </section>
        )
      })}
    </div>
  )
}

function Card({ card, className }: { card: BoardCard; className?: string }) {
  const title = summaryLine(card.title, 120)
  const where = card.requirementTitle && card.requirementTitle !== card.title ? card.requirementTitle : undefined
  return (
    <li className={className}>
      <Link to={card.href} className="board-card" style={{ '--tone': toneVar(card.tone) } as CSSProperties}>
        <span className="board-card-title">{title}</span>
        {card.detail && <span className="board-card-detail">{summaryLine(card.detail, 140)}</span>}
        {where && <span className="board-card-where truncate" title={where}>{where}</span>}
        <span className="board-card-foot">
          <span className="board-card-state">
            <StatusDot tone={card.tone} pulse={card.live} />
            {card.label}
          </span>
          {card.harness && (
            <span className="board-card-agent truncate" title={[card.harnessLabel, card.role && `角色 ${card.role}`].filter(Boolean).join(' · ')}>
              <AgentIcon harness={card.harness} size={12} />
              <span className="truncate">{card.harnessLabel}</span>
            </span>
          )}
          {card.machine && <span className="board-card-machine truncate" title={card.machine}><Laptop aria-hidden /><span className="truncate">{card.machine}</span></span>}
          {card.at && <span className="board-card-time num" title={fmtDateTime(card.at)}>{fmtRelative(card.at)}</span>}
        </span>
      </Link>
    </li>
  )
}
