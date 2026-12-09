import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Laptop,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import {
  BOARD_COLUMNS,
  collectBoardFacets,
  filterBoardCards,
  harnessDisplayName,
  resolveCardColumn,
  type BoardCard,
  type BoardColumnId,
  type BoardMode,
} from '../lib/execution-board'
import { fmtDuration, fmtRelative, fmtTime } from '../lib/format'
import { prefersReducedMotion } from '../lib/motion'
import { Link, navigate } from '../lib/router'
import { toneSoftVar, toneVar } from '../lib/status'
import { BeeGlyph } from './bee-glyph'
import { AgentIcon, agentGlyph } from './steward/talk-picker'
import {
  EmptyState,
  ErrorState,
  Menu,
  Segmented,
  SelectMenu,
  Skeleton,
  StatusDot,
  toast,
  type MenuItem,
  type SelectMenuOption,
} from './ui'
import './execution-board.css'

export interface ExecutionBoardProps {
  /** 用于持久化「自动/手动模式、手动列覆盖、已归档卡片」的作用域键（如 `run:${runId}` 或 `space:${spaceId}`） */
  scopeKey: string
  title?: string
  subtitle?: string
  cards: BoardCard[]
  loading?: boolean
  error?: Error
  onRetry?: () => void
  onRefresh?: () => void
  refreshing?: boolean
  /** 可选插槽：运行页可把 ViewSwitch 放在顶部工具栏左侧 */
  toolbar?: ReactNode
  /** 点卡片「打开会话」回调；未传时默认 navigate(card.sessionHref) */
  onOpenSession?: (card: BoardCard) => void
}

interface BoardPrefs {
  mode: BoardMode
  manualColumns: Record<string, BoardColumnId>
  archivedIds: string[]
}

const DEFAULT_PREFS: BoardPrefs = {
  mode: 'auto',
  manualColumns: {},
  archivedIds: [],
}

const VALID_COLUMNS = new Set<BoardColumnId>(BOARD_COLUMNS.map((c) => c.id))

function storageKey(scopeKey: string): string {
  return `meshonal.board.${scopeKey}`
}

function loadPrefs(scopeKey: string): BoardPrefs {
  try {
    const raw = localStorage.getItem(storageKey(scopeKey))
    if (!raw) return DEFAULT_PREFS
    const parsed = JSON.parse(raw) as Partial<BoardPrefs> | null
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PREFS
    const mode: BoardMode = parsed.mode === 'manual' ? 'manual' : 'auto'
    const manualColumns: Record<string, BoardColumnId> = {}
    if (parsed.manualColumns && typeof parsed.manualColumns === 'object') {
      for (const [k, v] of Object.entries(parsed.manualColumns)) {
        if (typeof v === 'string' && VALID_COLUMNS.has(v as BoardColumnId)) {
          manualColumns[k] = v as BoardColumnId
        }
      }
    }
    const archivedIds = Array.isArray(parsed.archivedIds)
      ? parsed.archivedIds.filter((id): id is string => typeof id === 'string')
      : []
    return { mode, manualColumns, archivedIds }
  } catch {
    return DEFAULT_PREFS
  }
}

function savePrefs(scopeKey: string, prefs: BoardPrefs): void {
  try {
    localStorage.setItem(storageKey(scopeKey), JSON.stringify(prefs))
  } catch {
    // 隐私模式或存储空间满时仅保留当前内存状态
  }
}

function BoardCardItem({
  card,
  columnId,
  mode,
  hasManualOverride,
  archived,
  exiting,
  entering,
  onOpenSession,
  onMoveColumn,
  onResetColumn,
  onArchive,
  onRestore,
}: {
  card: BoardCard
  columnId: BoardColumnId
  mode: BoardMode
  hasManualOverride: boolean
  archived: boolean
  exiting?: boolean
  entering?: boolean
  onOpenSession: (card: BoardCard) => void
  onMoveColumn: (cardId: string, col: BoardColumnId) => void
  onResetColumn: (cardId: string) => void
  onArchive: (card: BoardCard) => void
  onRestore: (card: BoardCard) => void
}) {
  const menuBtn = useRef<HTMLButtonElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const canArchive = columnId === 'review' || columnId === 'idle'

  const menuItems: MenuItem[] = useMemo(() => {
    const list: MenuItem[] = BOARD_COLUMNS.map((col, idx) => ({
      id: `move:${col.id}`,
      section: idx === 0 ? '移至列位' : undefined,
      label: col.label,
      checked: col.id === columnId,
      onSelect: () => onMoveColumn(card.id, col.id),
    }))
    if (hasManualOverride) {
      list.push({
        id: 'reset-auto',
        label: '恢复自动列位',
        icon: RotateCcw,
        separator: true,
        onSelect: () => onResetColumn(card.id),
      })
    }
    if (archived) {
      list.push({
        id: 'restore',
        label: '恢复到看板',
        icon: ArchiveRestore,
        separator: !hasManualOverride,
        onSelect: () => onRestore(card),
      })
    } else if (canArchive) {
      list.push({
        id: 'archive',
        label: '归档移出',
        icon: Archive,
        separator: !hasManualOverride,
        onSelect: () => onArchive(card),
      })
    }
    return list
  }, [archived, canArchive, card, columnId, hasManualOverride, onArchive, onMoveColumn, onResetColumn, onRestore])

  const statusStyle = {
    '--tone': card.statusTone === 'pending' ? 'var(--text-2)' : toneVar(card.statusTone),
    '--tone-soft': toneSoftVar(card.statusTone),
  } as CSSProperties

  const agentText = card.harnessLabel ?? (card.harnessKey ? harnessDisplayName(card.harnessKey) : undefined)
  const showRole = Boolean(card.role && card.role !== agentText && card.role !== card.harnessKey)
  const agentTip = [agentText, card.role && `角色 ${card.role}`, card.model].filter(Boolean).join(' · ')

  return (
    <div className="collapse-exit eb-card-wrap" data-exiting={exiting || undefined}>
      <div>
        <article
          className={`eb-card${card.spinning ? ' is-live' : ''}${archived ? ' is-archived' : ''}${entering ? ' eb-card-enter' : ''}`}
          data-tone={card.statusTone}
        >
          <div className="eb-card-head">
            <h3 className="eb-card-title truncate" title={card.title}>
              {card.title}
            </h3>
            <div className="eb-card-head-right">
              <span className="eb-status" style={statusStyle}>
                <StatusDot tone={card.statusTone} pulse={card.spinning} />
                <span>{card.statusLabel}</span>
              </span>
              {mode === 'manual' && (
                <>
                  <button
                    ref={menuBtn}
                    type="button"
                    className="eb-menu-btn pressable"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-label={`调整「${card.title}」的列位`}
                    title="调整列位"
                    onClick={() => setMenuOpen((v) => !v)}
                  >
                    <MoreHorizontal size={14} aria-hidden />
                  </button>
              <Menu
                open={menuOpen}
                onClose={() => setMenuOpen(false)}
                anchor={menuBtn}
                placement="bottom-end"
                ariaLabel={`调整「${card.title}」的列位`}
                minWidth={164}
                items={menuItems}
              />
            </>
          )}
        </div>
      </div>

      <div className="eb-context">
        {card.requirementId &&
          (card.taskHref ? (
            <Link
              to={card.taskHref}
              className="eb-ctx-task truncate"
              title={card.requirementTitle ? `${card.requirementId} · ${card.requirementTitle}` : card.requirementId}
              onClick={(e) => e.stopPropagation()}
            >
              {card.requirementId}
            </Link>
          ) : (
            <span
              className="eb-ctx-task truncate"
              title={card.requirementTitle ? `${card.requirementId} · ${card.requirementTitle}` : card.requirementId}
            >
              {card.requirementId}
            </span>
          ))}
        {card.requirementId && <span className="eb-ctx-dot" aria-hidden>·</span>}
        <span
          className="eb-ctx-machine truncate"
          title={card.cwd ? `${card.machineLabel}\n${card.cwd}` : card.machineLabel}
        >
          <Laptop size={11} aria-hidden />
          <span className="truncate">{card.machineLabel}</span>
        </span>
      </div>

      {(agentText || card.stage || archived) && (
        <div className="eb-meta">
          {agentText && (
            <span className="eb-chip eb-chip-agent" title={agentTip}>
              {card.harnessKey ? (
                <AgentIcon harness={card.harnessKey} size={12} />
              ) : agentText === '总管' ? (
                <BeeGlyph className="eb-bee-glyph" aria-hidden />
              ) : null}
              <span className="eb-chip-harness">{agentText}</span>
              {showRole && <span className="eb-chip-role truncate">· {card.role}</span>}
            </span>
          )}

          {card.stage && (
            <span className="eb-chip eb-chip-stage truncate" title={`阶段：${card.stage}`}>
              <span className="truncate">{card.stage}</span>
            </span>
          )}

          {archived && <span className="eb-chip eb-chip-archived">已归档</span>}
        </div>
      )}

      {card.subtitle && (
        <p
          className={`eb-card-summary${card.statusTone === 'failed' ? ' is-failed' : ''}`}
          title={card.subtitle}
        >
          {card.subtitle}
        </p>
      )}

      <div className="eb-card-foot">
        <button
          type="button"
          className="eb-open-btn pressable"
          title={
            card.messageCount && card.messageCount > 0
              ? `${card.sessionLabel ?? '打开会话'}（${card.messageCount} 条消息）`
              : undefined
          }
          onClick={() => onOpenSession(card)}
        >
          <ChevronRight size={13} aria-hidden />
          <span>{card.sessionLabel ?? '打开会话'}</span>
        </button>

        <div className="eb-card-foot-right">
          {card.messageCount !== undefined && card.messageCount > 0 && (
            <span className={`eb-meta-count num${card.updatedAt ? ' has-time' : ''}`}>
              {card.messageCount} 条
            </span>
          )}
          {card.updatedAt ? (
            <span className="eb-meta-time num" title={fmtTime(card.updatedAt)}>
              {fmtRelative(card.updatedAt)}
            </span>
          ) : card.durationMs !== undefined && card.durationMs > 0 ? (
            <span className="eb-meta-time num">{fmtDuration(card.durationMs)}</span>
          ) : null}

          {archived ? (
            <button
              type="button"
              className="eb-archive-action is-restore pressable"
              aria-label={`恢复「${card.title}」`}
              title="恢复到看板"
              onClick={() => onRestore(card)}
            >
              <ArchiveRestore size={13} aria-hidden />
            </button>
          ) : canArchive ? (
            <button
              type="button"
              className="eb-archive-action pressable"
              aria-label={`归档「${card.title}」`}
              title="归档移出看板"
              onClick={() => onArchive(card)}
            >
              <Archive size={13} aria-hidden />
            </button>
          ) : null}
        </div>
      </div>
        </article>
      </div>
    </div>
  )
}

/**
 * 通用 5 列 Agent 执行看板（自动流转 + 手动编排）：
 * 同时服务于单次运行看板（/run/:runId?view=board）与空间全局看板（/board）。
 */
export function ExecutionBoard({
  scopeKey,
  title,
  subtitle,
  cards,
  loading = false,
  error,
  onRetry,
  onRefresh,
  refreshing = false,
  toolbar,
  onOpenSession,
}: ExecutionBoardProps) {
  const [prefs, setPrefs] = useState<BoardPrefs>(() => loadPrefs(scopeKey))
  const [query, setQuery] = useState('')
  const [machine, setMachine] = useState('all')
  const [harness, setHarness] = useState('all')
  const [showArchived, setShowArchived] = useState(false)
  const [exitingIds, setExitingIds] = useState<Set<string>>(() => new Set())
  const [enteringIds, setEnteringIds] = useState<Set<string>>(() => new Set())
  const timersRef = useRef<number[]>([])

  useEffect(() => {
    return () => {
      for (const t of timersRef.current) window.clearTimeout(t)
      timersRef.current = []
    }
  }, [])

  // 切换作用域（如从一个运行跳到另一个运行或切换空间）时重新加载该作用域的偏好
  const prevScope = useRef(scopeKey)
  useEffect(() => {
    if (prevScope.current === scopeKey) return
    prevScope.current = scopeKey
    setPrefs(loadPrefs(scopeKey))
    setQuery('')
    setMachine('all')
    setHarness('all')
    setShowArchived(false)
    setExitingIds(new Set())
    setEnteringIds(new Set())
  }, [scopeKey])

  const updatePrefs = (updater: (prev: BoardPrefs) => BoardPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev)
      savePrefs(scopeKey, next)
      return next
    })
  }

  const archivedSet = useMemo(() => new Set(prefs.archivedIds), [prefs.archivedIds])
  const archivedCount = useMemo(
    () => cards.filter((c) => archivedSet.has(c.id)).length,
    [cards, archivedSet],
  )
  const manualOverrideCount = useMemo(
    () => Object.keys(prefs.manualColumns).length,
    [prefs.manualColumns],
  )

  const facets = useMemo(() => collectBoardFacets(cards), [cards])

  const machineOptions = useMemo<SelectMenuOption<string>[]>(() => {
    const opts: SelectMenuOption<string>[] = [
      { value: 'all', label: '全部机器' },
      ...facets.machines.map((m) => ({
        value: m.key,
        label: `${m.label} (${m.count})`,
        icon: Laptop,
      })),
    ]
    if (machine !== 'all' && !facets.machines.some((m) => m.key === machine)) {
      opts.push({ value: machine, label: `${machine} (0)`, icon: Laptop })
    }
    return opts
  }, [facets.machines, machine])

  const harnessOptions = useMemo<SelectMenuOption<string>[]>(() => {
    const opts: SelectMenuOption<string>[] = [
      { value: 'all', label: '全部 Agent' },
      ...facets.harnesses.map((h) => ({
        value: h.key,
        label: `${h.label} (${h.count})`,
        icon: agentGlyph(h.key),
      })),
    ]
    if (harness !== 'all' && !facets.harnesses.some((h) => h.key === harness)) {
      opts.push({
        value: harness,
        label: `${harnessDisplayName(harness)} (0)`,
        icon: agentGlyph(harness),
      })
    }
    return opts
  }, [facets.harnesses, harness])

  const visibleCards = useMemo(
    () =>
      filterBoardCards(
        cards,
        { query, machine, harness, showArchived },
        archivedSet,
      ),
    [cards, query, machine, harness, showArchived, archivedSet],
  )

  const columnsMap = useMemo(() => {
    const grouped: Record<BoardColumnId, BoardCard[]> = {
      attention: [],
      running: [],
      review: [],
      todo: [],
      idle: [],
    }
    for (const card of visibleCards) {
      const col = resolveCardColumn(card, prefs.mode, prefs.manualColumns)
      grouped[col].push(card)
    }
    return grouped
  }, [visibleCards, prefs.mode, prefs.manualColumns])

  const hasFilters = query.trim().length > 0 || machine !== 'all' || harness !== 'all'
  const resetFilters = () => {
    setQuery('')
    setMachine('all')
    setHarness('all')
  }

  const handleOpenSession = (card: BoardCard) => {
    if (onOpenSession) onOpenSession(card)
    else navigate(card.sessionHref)
  }

  const markEntering = (cardId: string) => {
    if (prefersReducedMotion()) return
    setEnteringIds((prev) => new Set(prev).add(cardId))
    const t = window.setTimeout(() => {
      setEnteringIds((prev) => {
        if (!prev.has(cardId)) return prev
        const next = new Set(prev)
        next.delete(cardId)
        return next
      })
    }, 260)
    timersRef.current.push(t)
  }

  const commitWithExit = (cardId: string, commit: () => void, animateEnterAfter = false) => {
    if (prefersReducedMotion()) {
      commit()
      return
    }
    setExitingIds((prev) => new Set(prev).add(cardId))
    const t = window.setTimeout(() => {
      setExitingIds((prev) => {
        if (!prev.has(cardId)) return prev
        const next = new Set(prev)
        next.delete(cardId)
        return next
      })
      commit()
      if (animateEnterAfter) markEntering(cardId)
    }, 220)
    timersRef.current.push(t)
  }

  const handleArchive = (card: BoardCard) => {
    const commit = () => {
      updatePrefs((prev) =>
        prev.archivedIds.includes(card.id)
          ? prev
          : { ...prev, archivedIds: [...prev.archivedIds, card.id] },
      )
      toast(`已归档「${card.title}」`, {
        undo: () => {
          updatePrefs((prev) => ({
            ...prev,
            archivedIds: prev.archivedIds.filter((id) => id !== card.id),
          }))
          markEntering(card.id)
        },
      })
    }
    // 隐藏已归档时卡片会移出当前列：先平滑折叠收起再落盘，避免下方面板跳帧
    if (!showArchived) commitWithExit(card.id, commit)
    else commit()
  }

  const handleRestore = (card: BoardCard) => {
    updatePrefs((prev) => ({
      ...prev,
      archivedIds: prev.archivedIds.filter((id) => id !== card.id),
    }))
    markEntering(card.id)
    toast(`已恢复「${card.title}」到看板`)
  }

  const handleMoveColumn = (cardId: string, col: BoardColumnId) => {
    const target = cards.find((c) => c.id === cardId)
    const curCol = target ? resolveCardColumn(target, prefs.mode, prefs.manualColumns) : undefined
    const commit = () =>
      updatePrefs((prev) => ({
        ...prev,
        manualColumns: { ...prev.manualColumns, [cardId]: col },
      }))
    if (curCol && curCol !== col) commitWithExit(cardId, commit, true)
    else commit()
  }

  const handleResetColumn = (cardId: string) => {
    const target = cards.find((c) => c.id === cardId)
    const curCol = target ? resolveCardColumn(target, prefs.mode, prefs.manualColumns) : undefined
    const commit = () =>
      updatePrefs((prev) => {
        const next = { ...prev.manualColumns }
        delete next[cardId]
        return { ...prev, manualColumns: next }
      })
    if (target && curCol && curCol !== target.autoColumn) commitWithExit(cardId, commit, true)
    else commit()
  }

  const handleResetAllManual = () => {
    updatePrefs((prev) => ({ ...prev, manualColumns: {} }))
  }

  const controls = (
    <div className="eb-controls">
      <Segmented<BoardMode>
        size="sm"
        ariaLabel="看板排布模式"
        value={prefs.mode}
        onChange={(mode) => updatePrefs((prev) => ({ ...prev, mode }))}
        options={[
          { value: 'manual', label: '手动' },
          { value: 'auto', label: '自动' },
        ]}
      />
      <button
        type="button"
        className="btn btn-sm eb-archive-btn"
        aria-pressed={showArchived}
        data-active={showArchived || undefined}
        onClick={() => setShowArchived((v) => !v)}
      >
        <Archive size={13} aria-hidden />
        <span>已归档</span>
        {archivedCount > 0 && <span className="eb-pill-count num">{archivedCount}</span>}
      </button>
      {onRefresh && (
        <button
          type="button"
          className="btn btn-sm btn-icon"
          aria-label="刷新看板"
          title="刷新看板"
          disabled={refreshing}
          onClick={onRefresh}
        >
          <RefreshCw size={13} className={refreshing ? 'spin' : undefined} aria-hidden />
        </button>
      )}
    </div>
  )

  const embedded = Boolean(toolbar)

  return (
    <div className="eb-root" data-embedded={embedded || undefined}>
      {embedded ? (
        <div className="eb-topbar">
          {toolbar}
          {title && (
            <div className="eb-heading">
              <h1 className="eb-title">{title}</h1>
              {subtitle && <p className="eb-subtitle">{subtitle}</p>}
            </div>
          )}
          <span className="spacer" />
          {controls}
        </div>
      ) : (
        <header className="eb-header">
          {(title || subtitle) && (
            <div className="eb-heading">
              {title && <h1 className="eb-title">{title}</h1>}
              {subtitle && <p className="eb-subtitle">{subtitle}</p>}
            </div>
          )}
          {controls}
        </header>
      )}

      <div className="eb-workspace">
        <div className="eb-filters">
          <div className="eb-search">
            <Search className="eb-search-icon" aria-hidden />
            <input
              type="search"
              className="eb-search-input"
              value={query}
              placeholder="搜索任务、节点、机器、Agent…"
              aria-label="搜索看板卡片"
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="eb-search-clear"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
              >
                <X size={12} aria-hidden />
              </button>
            )}
          </div>

          <SelectMenu
            size="sm"
            className="eb-select"
            ariaLabel="按执行机器筛选"
            value={machine}
            options={machineOptions}
            onChange={setMachine}
          />

          <SelectMenu
            size="sm"
            className="eb-select"
            ariaLabel="按 Agent 筛选"
            value={harness}
            options={harnessOptions}
            onChange={setHarness}
          />

          {hasFilters && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>
              重置筛选
            </button>
          )}

          {cards.length > 0 && (
            <span className="eb-filter-summary num">
              {hasFilters || (!showArchived && archivedCount > 0)
                ? `显示 ${visibleCards.length} / ${cards.length}`
                : `共 ${cards.length} 项`}
            </span>
          )}
        </div>

        {prefs.mode === 'manual' && (
          <div className="eb-legend view-fade">
            <span>手动编排模式：可通过卡片右上角菜单调整列位，切回「自动」即可恢复实时流转。</span>
            {manualOverrideCount > 0 && (
              <button type="button" className="eb-legend-reset pressable" onClick={handleResetAllManual}>
                恢复默认列位
              </button>
            )}
          </div>
        )}

        {error && cards.length > 0 && (
          <div className="eb-inline-err" role="alert">
            <span>刷新会话状态失败：{error.message}</span>
            {onRetry && (
              <button type="button" className="btn btn-xs" onClick={onRetry}>
                重试
              </button>
            )}
          </div>
        )}

        {error && cards.length === 0 ? (
          <ErrorState error={error} onRetry={onRetry} />
        ) : loading && cards.length === 0 ? (
          <div className="eb-grid" role="status" aria-label="看板骨架">
            {BOARD_COLUMNS.map((col, idx) => (
              <section key={col.id} className="eb-col" data-col={col.id}>
                <header className="eb-col-head">
                  <div className="eb-col-label">
                    <StatusDot tone={col.tone} />
                    <span className="eb-col-title">{col.label}</span>
                  </div>
                  <Skeleton w={20} h={16} r={999} />
                </header>
                <div className="eb-col-list">
                  {Array.from({ length: idx < 3 ? 2 : 1 }, (_, i) => (
                    <div key={i} className="eb-sk-card">
                      <div className="eb-sk-row">
                        <Skeleton w="62%" h={13} />
                        <Skeleton w={46} h={18} r={999} />
                      </div>
                      <div className="eb-sk-row">
                        <Skeleton w="38%" h={16} r={4} />
                        <Skeleton w="42%" h={16} r={4} />
                      </div>
                      <Skeleton w="84%" h={11} />
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        ) : cards.length > 0 && visibleCards.length === 0 ? (
          <EmptyState
            compact
            title="没有符合筛选条件的卡片"
            body={
              archivedCount > 0 && !showArchived && !hasFilters
                ? '当前看板卡片均已归档，可点击右上角「已归档」查看或恢复。'
                : '试试调整搜索词、机器或 Agent 筛选条件，或点击下方按钮重置。'
            }
            action={
              hasFilters ? (
                <button type="button" className="btn btn-sm" onClick={resetFilters}>
                  重置筛选
                </button>
              ) : archivedCount > 0 && !showArchived ? (
                <button type="button" className="btn btn-sm" onClick={() => setShowArchived(true)}>
                  查看已归档
                </button>
              ) : undefined
            }
          />
        ) : (
          <div key={`${prefs.mode}-${showArchived ? 'arch' : 'live'}`} className="eb-grid view-fade">
            {BOARD_COLUMNS.map((col) => {
              const colCards = columnsMap[col.id]
              return (
                <section
                  key={col.id}
                  className="eb-col"
                  data-col={col.id}
                  data-has-items={colCards.length > 0 || undefined}
                  aria-label={`${col.label}（${colCards.length}）`}
                >
                  <header className="eb-col-head">
                    <div className="eb-col-label">
                      <StatusDot tone={col.tone} pulse={col.id === 'running' && colCards.length > 0} />
                      <span className="eb-col-title">{col.label}</span>
                    </div>
                    <span className="eb-col-count num">{colCards.length}</span>
                  </header>

                  <div className="eb-col-list">
                    {colCards.length === 0 ? (
                      <div className="eb-col-empty">{col.emptyText}</div>
                    ) : (
                      colCards.map((card) => (
                        <BoardCardItem
                          key={card.id}
                          card={card}
                          columnId={col.id}
                          mode={prefs.mode}
                          hasManualOverride={Boolean(prefs.manualColumns[card.id])}
                          archived={archivedSet.has(card.id)}
                          exiting={exitingIds.has(card.id)}
                          entering={enteringIds.has(card.id)}
                          onOpenSession={handleOpenSession}
                          onMoveColumn={handleMoveColumn}
                          onResetColumn={handleResetColumn}
                          onArchive={handleArchive}
                          onRestore={handleRestore}
                        />
                      ))
                    )}
                  </div>
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
