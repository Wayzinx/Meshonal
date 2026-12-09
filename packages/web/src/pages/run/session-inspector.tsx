import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  Filter,
  Folder,
  GitFork,
  Globe,
  Image as ImageIcon,
  Monitor,
  RotateCw,
  Smartphone,
  SquareTerminal,
  Tablet,
  WrapText,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { ArtifactContent, NodeDetail } from '@meshonal/core'
import { useSource } from '../../api'
import { AgentIcon } from '../../components/steward/talk-picker'
import { Dialog, EmptyState, Segmented, SelectMenu, Skeleton, StatusDot, toast } from '../../components/ui'
import { harnessDisplayName } from '../../lib/execution-board'
import { fmtDuration, fmtTime } from '../../lib/format'
import { prefersReducedMotion } from '../../lib/motion'
import { ChangesCard } from './changes/changes-card'
import { InteractiveTerminal } from './interactive-terminal'
import type {
  InspectorTabId,
  MediaPreviewItem,
  SessionInspectorModel,
  SubagentCallItem,
  TerminalCommandItem,
} from './session-inspector-model'
import { svgToDataUrl } from './session-rich-step'
import './session-inspector.css'

type ViewportMode = 'desktop' | 'tablet' | 'mobile'

interface ArtifactCacheEntry {
  status: 'loading' | 'ready' | 'error'
  url?: string
  error?: string
}

const TAB_DEFS: Array<{ id: InspectorTabId; label: string; icon: LucideIcon }> = [
  { id: 'code', label: '代码', icon: FileDiff },
  { id: 'terminal', label: '终端', icon: SquareTerminal },
  { id: 'browser', label: '浏览器', icon: Globe },
  { id: 'media', label: '图片', icon: ImageIcon },
  { id: 'subagents', label: '子 Agent', icon: GitFork },
]

const SUB_STATUS_LABEL: Record<SubagentCallItem['status'], string> = {
  running: '运行中',
  succeeded: '已完成',
  failed: '失败',
}

function isFailedCommand(c: TerminalCommandItem): boolean {
  return c.ok === false || (c.exitCode !== undefined && c.exitCode !== 0)
}

function artifactToImageUrl(art: ArtifactContent): string | null {
  const mt = (art.mediaType || '').toLowerCase()
  if (mt.includes('svg') || art.content.trim().startsWith('<svg')) {
    if (art.encoding === 'base64') return `data:image/svg+xml;base64,${art.content}`
    return svgToDataUrl(art.content)
  }
  if (mt.startsWith('image/')) {
    if (art.content.startsWith('data:image/')) return art.content
    return `data:${art.mediaType};base64,${art.content}`
  }
  if (art.encoding === 'base64') {
    return `data:${art.mediaType || 'image/png'};base64,${art.content}`
  }
  return null
}

type TerminalSubMode = 'history' | 'interactive'

function TerminalPanel({
  runId,
  nodeId,
  commands,
  failedCommands,
  cwd,
  resumeCommand,
  highlightId,
  highlightNonce,
  onInteractiveRunning,
}: {
  runId: string
  nodeId: string
  commands: TerminalCommandItem[]
  failedCommands: number
  cwd?: string
  resumeCommand?: string
  highlightId?: string
  highlightNonce?: number
  onInteractiveRunning?: (running: boolean) => void
}) {
  const [subMode, setSubMode] = useState<TerminalSubMode>(() => (commands.length === 0 ? 'interactive' : 'history'))
  const [onlyFailed, setOnlyFailed] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>()
    for (const c of commands) {
      if (isFailedCommand(c) || c.id === highlightId) init.add(c.id)
    }
    if (init.size === 0 && commands.length > 0 && commands.length <= 2) {
      init.add(commands[commands.length - 1]!.id)
    }
    return init
  })
  const rowRefs = useRef(new Map<string, HTMLDivElement>())
  const autoExpandedFailed = useRef(new Set<string>(commands.filter(isFailedCommand).map((c) => c.id)))

  useEffect(() => {
    if (failedCommands === 0 && onlyFailed) setOnlyFailed(false)
  }, [failedCommands, onlyFailed])

  // 实时流式执行中若有命令新变为失败，自动展开一次以便立刻看到报错
  useEffect(() => {
    const newlyFailed = commands.filter((c) => isFailedCommand(c) && !autoExpandedFailed.current.has(c.id))
    if (!newlyFailed.length) return
    for (const c of newlyFailed) autoExpandedFailed.current.add(c.id)
    setExpanded((prev) => {
      const next = new Set(prev)
      for (const c of newlyFailed) next.add(c.id)
      return next
    })
  }, [commands])

  useEffect(() => {
    if (!highlightId) return
    setSubMode('history')
    setOnlyFailed(false)
    setExpanded((prev) => {
      if (prev.has(highlightId)) return prev
      const next = new Set(prev)
      next.add(highlightId)
      return next
    })
    const raf = requestAnimationFrame(() => {
      const el = rowRefs.current.get(highlightId)
      el?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' })
    })
    return () => cancelAnimationFrame(raf)
  }, [highlightId, highlightNonce])

  const shown = useMemo(() => (onlyFailed ? commands.filter(isFailedCommand) : commands), [commands, onlyFailed])

  async function copyCmd(id: string, cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedId(id)
      toast('已复制命令', { tone: 'success', duration: 1800 })
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500)
    } catch {
      toast('浏览器不允许复制', { tone: 'failed' })
    }
  }

  function toggle(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="si-term-wrap">
      <div className="si-term-modebar">
        <Segmented<TerminalSubMode>
          size="sm"
          ariaLabel="终端视图模式"
          value={subMode}
          onChange={setSubMode}
          options={[
            { value: 'history', label: '命令记录', count: commands.length },
            { value: 'interactive', label: '交互终端' },
          ]}
        />
        {subMode === 'history' && failedCommands > 0 && (
          <button
            type="button"
            className={`btn btn-xs${onlyFailed ? ' btn-primary' : ' btn-ghost'}`}
            onClick={() => setOnlyFailed((v) => !v)}
          >
            <Filter size={12} />
            仅看失败 ({failedCommands})
          </button>
        )}
      </div>

      {subMode === 'interactive' ? (
        <div key="interactive" className="si-term-pane view-fade">
          <InteractiveTerminal
            runId={runId}
            nodeId={nodeId}
            cwd={cwd}
            resumeCommand={resumeCommand}
            onRunningChange={onInteractiveRunning}
          />
        </div>
      ) : commands.length === 0 ? (
        <div key="history-empty" className="view-fade">
          <EmptyState
            compact
            icon={SquareTerminal}
            title="暂无命令执行记录"
            body="该节点执行命令行工具后会聚合在这里，也可切到「交互终端」直接连入工作区。"
          />
        </div>
      ) : (
        <div key="history" className="si-term-list view-fade">
        {shown.map((c) => {
          const failed = isFailedCommand(c)
          const isOpen = expanded.has(c.id)
          const focused = highlightId === c.id
          const exitTone = c.running ? 'running' : failed ? 'failed' : c.ok === true || c.exitCode === 0 ? 'success' : undefined
          const exitLabel = c.running
            ? '运行中'
            : c.exitCode !== undefined
              ? c.exitCode === 0
                ? '0'
                : `退出码 ${c.exitCode}`
              : c.ok === false
                ? '失败'
                : c.ok === true
                  ? '0'
                  : undefined

          return (
            <div
              key={c.id}
              ref={(el) => {
                if (el) rowRefs.current.set(c.id, el)
                else rowRefs.current.delete(c.id)
              }}
              className={`si-term-item${focused ? ' jump-highlight' : ''}`}
              data-failed={failed || undefined}
              data-focus={focused || undefined}
            >
              <div className="si-term-head">
                <button
                  type="button"
                  className="si-term-toggle"
                  aria-expanded={isOpen}
                  onClick={() => toggle(c.id)}
                  title={c.command}
                >
                  <ChevronRight className="si-term-chev" aria-hidden />
                  <span className="si-term-dollar mono" aria-hidden>$</span>
                  <span className="si-term-cmd mono truncate">{c.command}</span>
                </button>
                {exitLabel && (
                  <span className="si-exit-badge mono num" data-tone={exitTone}>
                    {c.running && <StatusDot tone="running" pulse />}
                    {exitLabel}
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-xs btn-ghost btn-icon"
                  title="复制命令"
                  aria-label="复制命令"
                  onClick={() => void copyCmd(c.id, c.command)}
                >
                  {copiedId === c.id ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </div>
              {(c.cwd || c.ms !== undefined || c.ts) && (
                <div className="si-term-meta mono">
                  {c.cwd && (
                    <span className="si-term-cwd" title={c.cwd}>
                      <Folder aria-hidden />
                      <span className="truncate">{c.cwd}</span>
                    </span>
                  )}
                  {c.ms !== undefined && c.ms > 0 && <span className="num">{fmtDuration(c.ms)}</span>}
                  {c.ts && <span className="num">{fmtTime(c.ts)}</span>}
                </div>
              )}
              <div className="expand" data-open={isOpen}>
                <div inert={!isOpen || undefined}>
                  <pre className="si-term-pre mono">
                    {c.output?.trim() ? c.output : c.running ? '命令运行中，等待输出' : '无输出'}
                  </pre>
                </div>
              </div>
            </div>
          )
        })}
        </div>
      )}
    </div>
  )
}

function BrowserPanel({ targets }: { targets: SessionInspectorModel['browserTargets'] }) {
  const [selectedId, setSelectedId] = useState<string>(() => targets[0]?.id ?? '')
  const [viewport, setViewport] = useState<ViewportMode>('desktop')
  const [reloadKey, setReloadKey] = useState(0)

  const current = useMemo(
    () => targets.find((t) => t.id === selectedId) ?? targets[0],
    [targets, selectedId],
  )

  useEffect(() => {
    if (current && current.id !== selectedId) setSelectedId(current.id)
  }, [current, selectedId])

  if (!current) {
    return (
      <div className="si-body">
        <EmptyState
          compact
          icon={Globe}
          title="暂无可预览页面"
          body="当运行产生网页交付入口或节点访问本地服务 URL 时，可直接在这里内嵌预览。"
        />
      </div>
    )
  }

  return (
    <>
      <div className="si-browser-bar">
        <div className="si-browser-row">
          {targets.length > 1 ? (
            <SelectMenu
              size="sm"
              className="si-browser-select"
              ariaLabel="预览目标"
              value={current.id}
              onChange={(id) => {
                setSelectedId(id)
                setReloadKey(0)
              }}
              options={targets.map((t) => ({
                value: t.id,
                label: t.label,
                description: t.kind === 'delivery' ? '交付产物预览' : t.url,
              }))}
            />
          ) : (
            <div className="si-target-pill" title={current.url}>
              <span className="si-target-kind" data-kind={current.kind}>
                {current.kind === 'delivery' ? '交付预览' : '页面'}
              </span>
              <span className="mono truncate">{current.label}</span>
            </div>
          )}
          {current.embeddable && (
            <button
              type="button"
              className="btn btn-xs btn-ghost btn-icon"
              title="刷新预览"
              aria-label="刷新预览"
              onClick={() => setReloadKey((k) => k + 1)}
            >
              <RotateCw size={13} />
            </button>
          )}
          <a
            className="btn btn-xs btn-ghost"
            href={current.url}
            target="_blank"
            rel="noopener noreferrer"
            title="在新标签页打开"
          >
            <ExternalLink size={12} />
            新标签页打开
          </a>
        </div>

        {current.embeddable && (
          <div className="si-browser-row">
            <Segmented<ViewportMode>
              size="sm"
              ariaLabel="预览视口尺寸"
              value={viewport}
              onChange={setViewport}
              options={[
                { value: 'desktop', label: '桌面', icon: Monitor },
                { value: 'tablet', label: '平板', icon: Tablet },
                { value: 'mobile', label: '手机', icon: Smartphone },
              ]}
            />
          </div>
        )}
      </div>

      <div className="si-browser-stage" data-viewport={viewport}>
        {current.embeddable ? (
          <div className="si-iframe-shell">
            {viewport !== 'desktop' && (
              <div className="si-viewport-cap mono">
                {viewport === 'tablet' ? '平板视口 · 768px' : '手机视口 · 375px'}
              </div>
            )}
            <iframe
              key={`${current.id}:${reloadKey}`}
              className="si-iframe"
              src={current.url}
              title={`预览 ${current.label}`}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            />
          </div>
        ) : (
          <div className="si-ext-card">
            <div className="si-ext-head">
              <Globe size={15} aria-hidden />
              <span className="truncate">{current.label}</span>
            </div>
            <div className="si-ext-url mono">{current.url}</div>
            <p className="si-ext-hint">外部站点通常限制 iframe 内嵌，点击下方按钮在新标签页打开完整页面。</p>
            <a
              className="btn btn-sm btn-primary"
              href={current.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={13} />
              新标签页打开
            </a>
          </div>
        )}
      </div>
    </>
  )
}

function MediaPanel({
  items,
  requirementId,
  cache,
  onEnsureLoaded,
  highlightId,
  highlightNonce,
}: {
  items: MediaPreviewItem[]
  requirementId?: string
  cache: Record<string, ArtifactCacheEntry>
  onEnsureLoaded: (item: MediaPreviewItem, force?: boolean) => void
  highlightId?: string
  highlightNonce?: number
}) {
  const [lightbox, setLightbox] = useState<{ item: MediaPreviewItem; url: string } | null>(null)
  const cardRefs = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    if (!requirementId) return
    for (const item of items) {
      if (item.kind === 'artifact' && item.path) onEnsureLoaded(item)
    }
  }, [items, requirementId, onEnsureLoaded])

  useEffect(() => {
    if (!highlightId) return
    const raf = requestAnimationFrame(() => {
      cardRefs.current.get(highlightId)?.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'nearest',
      })
    })
    return () => cancelAnimationFrame(raf)
  }, [highlightId, highlightNonce])

  const resolveItem = (item: MediaPreviewItem): { status: 'loading' | 'ready' | 'error'; url?: string; error?: string } => {
    if (item.kind === 'inline') {
      const url = item.dataUrl ?? (item.svg ? svgToDataUrl(item.svg) : undefined)
      return url ? { status: 'ready', url } : { status: 'error', error: '无法解析图片内容' }
    }
    if (!requirementId) return { status: 'loading' }
    const key = `${requirementId}:${item.path ?? ''}@${item.version ?? ''}`
    return cache[key] ?? { status: 'loading' }
  }

  if (items.length === 0) {
    return (
      <EmptyState
        compact
        icon={ImageIcon}
        title="暂无图片产物"
        body="节点产出的截图、视觉稿或工具返回的内联图片会集中展示在这里。"
      />
    )
  }

  return (
    <>
      <div className="si-media-grid">
        {items.map((item) => {
          const state = resolveItem(item)
          const focused = highlightId === item.id
          return (
            <button
              key={item.id}
              ref={(el) => {
                if (el) cardRefs.current.set(item.id, el)
                else cardRefs.current.delete(item.id)
              }}
              type="button"
              className={`si-media-card pressable${focused ? ' jump-highlight' : ''}`}
              data-focus={focused || undefined}
              title={item.path ?? item.title}
              onClick={() => {
                if (state.status === 'ready' && state.url) setLightbox({ item, url: state.url })
                else if (state.status === 'error' && item.kind === 'artifact') onEnsureLoaded(item, true)
              }}
            >
              <div className="si-media-frame">
                {state.status === 'loading' ? (
                  <Skeleton w="100%" h={112} r={0} />
                ) : state.status === 'ready' && state.url ? (
                  <img src={state.url} alt={item.title} loading="lazy" />
                ) : (
                  <div className="si-media-err">
                    <span>{state.error ?? '读取失败'}</span>
                    <span>点击重试</span>
                  </div>
                )}
              </div>
              <div className="si-media-meta">
                <span className="si-media-name truncate">{item.title}</span>
                {item.version !== undefined && <span className="si-media-ver mono">v{item.version}</span>}
              </div>
            </button>
          )
        })}
      </div>

      <Dialog
        open={lightbox !== null}
        onClose={() => setLightbox(null)}
        size="lg"
        title={lightbox?.item.title ?? '图片预览'}
        description={
          lightbox
            ? [
                lightbox.item.path,
                lightbox.item.version !== undefined ? `v${lightbox.item.version}` : undefined,
                lightbox.item.ts ? fmtTime(lightbox.item.ts) : undefined,
              ]
                .filter(Boolean)
                .join(' · ') || undefined
            : undefined
        }
        footer={
          lightbox ? (
            <a className="btn btn-sm btn-primary" href={lightbox.url} download={lightbox.item.title}>
              <Download size={13} />
              下载图片
            </a>
          ) : undefined
        }
      >
        {lightbox && (
          <div className="si-lightbox-stage">
            <img className="si-lightbox-img" src={lightbox.url} alt={lightbox.item.title} />
          </div>
        )}
      </Dialog>
    </>
  )
}

function SubagentsPanel({
  items,
  highlightId,
  highlightNonce,
  onNavigateSubagent,
}: {
  items: SubagentCallItem[]
  highlightId?: string
  highlightNonce?: number
  onNavigateSubagent?: (sub: SubagentCallItem) => void
}) {
  const cardRefs = useRef(new Map<string, HTMLDivElement>())

  useEffect(() => {
    if (!highlightId) return
    const raf = requestAnimationFrame(() => {
      cardRefs.current.get(highlightId)?.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'nearest',
      })
    })
    return () => cancelAnimationFrame(raf)
  }, [highlightId, highlightNonce])

  if (items.length === 0) {
    return (
      <EmptyState
        compact
        icon={GitFork}
        title="暂无子 Agent"
        body="当节点委派子 Agent、展开子节点或派生子流程时，状态与跳转入口会显示在这里。"
      />
    )
  }

  return (
    <div className="si-sub-list">
      {items.map((sub) => {
        const focused = highlightId === sub.id
        const canJump = Boolean((sub.targetRunId || sub.targetNodeId) && onNavigateSubagent)
        return (
          <div
            key={sub.id}
            ref={(el) => {
              if (el) cardRefs.current.set(sub.id, el)
              else cardRefs.current.delete(sub.id)
            }}
            className={`si-sub-card${focused ? ' jump-highlight' : ''}`}
            data-status={sub.status}
            data-focus={focused || undefined}
          >
            <div className="si-sub-top">
              {sub.status === 'running' ? (
                <StatusDot tone="running" pulse />
              ) : (
                <StatusDot tone={sub.status === 'failed' ? 'failed' : 'success'} />
              )}
              {sub.harness && <AgentIcon harness={sub.harness} size={14} />}
              <span className="si-sub-title truncate" title={sub.title}>{sub.title}</span>
              <span className="si-sub-state" data-status={sub.status}>
                {SUB_STATUS_LABEL[sub.status]}
              </span>
            </div>

            <div className="si-sub-meta">
              {sub.role && <span className="si-sub-role">{sub.role}</span>}
              {sub.harness && <span>{harnessDisplayName(sub.harness)}</span>}
              {sub.ms !== undefined && sub.ms > 0 && <span className="mono num">{fmtDuration(sub.ms)}</span>}
              {sub.ts && <span className="mono num">{fmtTime(sub.ts)}</span>}
            </div>

            {sub.prompt && (
              <p className="si-sub-prompt" title={sub.prompt}>
                {sub.prompt}
              </p>
            )}
            {sub.summary && <p className="si-sub-summary">{sub.summary}</p>}

            {canJump && (
              <div className="si-sub-foot">
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() => onNavigateSubagent!(sub)}
                >
                  <ArrowUpRight size={12} />
                  打开子会话
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export interface SessionInspectorProps {
  runId: string
  requirementId?: string
  nodeId: string
  nodeTitle: string
  detail: NodeDetail
  model: SessionInspectorModel
  activeTab: InspectorTabId
  highlightId?: string
  highlightNonce?: number
  onTabChange: (tab: InspectorTabId) => void
  onClose: () => void
  onNavigateSubagent?: (sub: SubagentCallItem) => void
}

/**
 * 右侧统一多标签工作台检视面板：按需渐进展开代码 Diff、终端输出、内嵌浏览器、图片产物与子 Agent 列表。
 */
export function SessionInspector({
  runId,
  requirementId,
  nodeId,
  nodeTitle,
  detail,
  model,
  activeTab,
  highlightId,
  highlightNonce,
  onTabChange,
  onClose,
  onNavigateSubagent,
}: SessionInspectorProps) {
  const ds = useSource()
  const [resolvedReqId, setResolvedReqId] = useState<string | undefined>(requirementId)
  const [terminalRunning, setTerminalRunning] = useState(false)
  const [artifactCache, setArtifactCache] = useState<Record<string, ArtifactCacheEntry>>({})
  const artifactCacheRef = useRef(artifactCache)
  artifactCacheRef.current = artifactCache
  const inFlight = useRef(new Set<string>())

  useEffect(() => {
    setResolvedReqId(requirementId)
  }, [requirementId])

  // 抽屉模式下未显式传 requirementId 时，仅在需要加载图片产物时按需补查一次 run 归属
  useEffect(() => {
    if (resolvedReqId || activeTab !== 'media') return
    if (!model.media.some((m) => m.kind === 'artifact')) return
    let cancelled = false
    void ds
      .run(runId)
      .then((r) => {
        if (!cancelled) setResolvedReqId(r.run.requirementId)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [ds, runId, resolvedReqId, activeTab, model.media])

  const ensureArtifactLoaded = useCallback(
    (item: MediaPreviewItem, force = false) => {
      if (item.kind !== 'artifact' || !item.path || !resolvedReqId) return
      const key = `${resolvedReqId}:${item.path}@${item.version ?? ''}`
      if (!force && (inFlight.current.has(key) || Boolean(artifactCacheRef.current[key]))) return
      inFlight.current.add(key)
      setArtifactCache((prev) => ({ ...prev, [key]: { status: 'loading' } }))
      void ds
        .artifact(resolvedReqId, item.path, item.version)
        .then((art) => {
          const url = artifactToImageUrl(art)
          setArtifactCache((prev) => ({
            ...prev,
            [key]: url ? { status: 'ready', url } : { status: 'error', error: '不支持的图片格式' },
          }))
        })
        .catch((err: unknown) => {
          setArtifactCache((prev) => ({
            ...prev,
            [key]: { status: 'error', error: err instanceof Error ? err.message : '读取产物失败' },
          }))
        })
        .finally(() => {
          inFlight.current.delete(key)
        })
    },
    [ds, resolvedReqId],
  )

  const changedFilesCount = detail.changes?.files.length ?? 0
  const counts: Record<InspectorTabId, number> = {
    code: changedFilesCount,
    terminal: model.commands.length,
    browser: model.browserTargets.length,
    media: model.media.length,
    subagents: model.subagents.length,
  }

  return (
    <div className="si-pane" aria-label="节点工作台检视面板">
      <header className="si-head">
        <div className="si-tabs" role="tablist" aria-label="检视面板标签">
          {TAB_DEFS.map((tab) => {
            const Icon = tab.icon
            const active = activeTab === tab.id
            const count = counts[tab.id]
            const hasFail = tab.id === 'terminal' && model.failedCommands > 0
            const hasRunningSub = tab.id === 'subagents' && model.runningSubagents > 0
            const hasLiveTerm = tab.id === 'terminal' && terminalRunning
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`si-tab pressable${active ? ' is-active' : ''}`}
                onClick={() => onTabChange(tab.id)}
              >
                {hasRunningSub || hasLiveTerm ? <StatusDot tone="running" pulse /> : <Icon aria-hidden />}
                <span>{tab.label}</span>
                {count > 0 && (
                  <span className={`si-tab-count num${hasFail ? ' is-fail' : ''}`}>{count}</span>
                )}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          className="btn btn-xs btn-ghost btn-icon si-close"
          aria-label="收起检视面板"
          title="收起检视面板"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      {activeTab === 'browser' ? (
        <div key="browser" className="si-body is-browser view-fade" role="tabpanel" aria-label="浏览器预览">
          <BrowserPanel key={`${runId}/${nodeId}`} targets={model.browserTargets} />
        </div>
      ) : (
        <div key={activeTab} className={`si-body view-fade${activeTab === 'terminal' ? ' is-terminal' : ''}`} role="tabpanel" aria-label={TAB_DEFS.find((t) => t.id === activeTab)?.label}>
          {activeTab === 'code' &&
            (detail.changes && detail.changes.files.length > 0 ? (
              <CodeInspectorPanel
                key={`${runId}/${nodeId}`}
                runId={runId}
                nodeId={nodeId}
                nodeTitle={nodeTitle}
                changes={detail.changes}
              />
            ) : (
              <EmptyState
                compact
                icon={FileDiff}
                title="暂无代码改动"
                body="该节点产生代码仓库或产物文件变更后，会在这里展示文件列表与行级 Diff。"
              />
            ))}

          {activeTab === 'terminal' && (
            <TerminalPanel
              key={`${runId}/${nodeId}`}
              runId={runId}
              nodeId={nodeId}
              commands={model.commands}
              failedCommands={model.failedCommands}
              cwd={model.terminalCwd}
              resumeCommand={model.resumeCommand}
              highlightId={highlightId}
              highlightNonce={highlightNonce}
              onInteractiveRunning={setTerminalRunning}
            />
          )}

          {activeTab === 'media' && (
            <MediaPanel
              key={`${runId}/${nodeId}`}
              items={model.media}
              requirementId={resolvedReqId}
              cache={artifactCache}
              onEnsureLoaded={ensureArtifactLoaded}
              highlightId={highlightId}
              highlightNonce={highlightNonce}
            />
          )}

          {activeTab === 'subagents' && (
            <SubagentsPanel
              key={`${runId}/${nodeId}`}
              items={model.subagents}
              highlightId={highlightId}
              highlightNonce={highlightNonce}
              onNavigateSubagent={onNavigateSubagent}
            />
          )}
        </div>
      )}
    </div>
  )
}

/** 代码检视面板：上方列出改动文件，下方直接内联展示所选文件的统一 Diff，避免右栏大面积留白。 */
function CodeInspectorPanel({
  runId,
  nodeId,
  nodeTitle,
  changes,
}: {
  runId: string
  nodeId: string
  nodeTitle: string
  changes: NonNullable<NodeDetail['changes']>
}) {
  const ds = useSource()
  const files = changes.files
  const [picked, setPicked] = useState<string>(() => files[0]?.path ?? '')
  const activePath = files.some((f) => f.path === picked) ? picked : (files[0]?.path ?? '')
  const [patch, setPatch] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [wrapLines, setWrapLines] = useState(true)

  useEffect(() => {
    if (!activePath) return
    let alive = true
    setPatch(null)
    setErr(null)
    ds.nodeDiff(runId, nodeId, activePath)
      .then((res) => {
        if (alive) setPatch(res.patch ?? '')
      })
      .catch((e: Error) => {
        if (alive) setErr(e.message || '读取 Diff 失败')
      })
    return () => {
      alive = false
    }
  }, [ds, runId, nodeId, activePath])

  const diffLines = useMemo(() => (patch ? patch.split('\n').slice(0, 260) : []), [patch])

  return (
    <div className="si-code-wrap">
      <ChangesCard runId={runId} nodeId={nodeId} nodeTitle={nodeTitle} changes={changes} limit={50} bare />
      {activePath && (
        <div className="si-diff-box" aria-label="代码改动预览">
          <div className="si-diff-head">
            <div className="si-diff-files" role="tablist" aria-label="切换预览文件">
              {files.slice(0, 8).map((f) => {
                const base = f.path.split('/').at(-1) ?? f.path
                const on = f.path === activePath
                return (
                  <button
                    key={f.path}
                    type="button"
                    role="tab"
                    aria-selected={on}
                    className={`si-diff-pill pressable mono truncate${on ? ' is-on' : ''}`}
                    title={f.path}
                    onClick={() => setPicked(f.path)}
                  >
                    {base}
                  </button>
                )
              })}
            </div>
            <button
              type="button"
              className={`btn btn-xs${wrapLines ? ' btn-primary' : ' btn-ghost'} si-diff-wrap`}
              aria-pressed={wrapLines}
              title={wrapLines ? '已开启自动换行，点击切换为横向滚动' : '开启长行自动换行'}
              onClick={() => setWrapLines((v) => !v)}
            >
              <WrapText size={12} />
            </button>
          </div>
          {err ? (
            <div className="si-diff-empty">{err}</div>
          ) : patch === null ? (
            <div className="si-diff-empty">
              <Skeleton h={14} w="60%" />
            </div>
          ) : diffLines.length === 0 ? (
            <div className="si-diff-empty">该文件没有可显示的文本差异。</div>
          ) : (
            <pre key={activePath} className={`si-diff-pre view-fade${wrapLines ? ' is-wrap' : ''}`}>
              {diffLines.map((line, i) => {
                const cls =
                  line.startsWith('+') && !line.startsWith('+++')
                    ? 'is-add'
                    : line.startsWith('-') && !line.startsWith('---')
                      ? 'is-del'
                      : line.startsWith('@@')
                        ? 'is-hunk'
                        : 'is-ctx'
                return (
                  <span key={i} className={`si-diff-line ${cls}`}>
                    {line}
                  </span>
                )
              })}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}
