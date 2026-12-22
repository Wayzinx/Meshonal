import { useEffect, useMemo, useRef, useState } from 'react'
import { BadgeCheck, BookOpen, Check, ChevronDown, ChevronRight, Copy, FileCode2, FileDiff, FileJson, FileText, FolderOpen, GitCommitHorizontal, Image as ImageIcon, MessageSquare, Pencil, Send, Star, TriangleAlert, X } from 'lucide-react'
import type { ArtifactComment, ArtifactEditResponse, ArtifactFinalResponse, ArtifactKind, ArtifactListItem, RequirementDetail, RunDetail } from '@meshonal/core'
import { invalidate, useAsync, useSource } from '../../api'
import { Avatar, EmptyState, ErrorState, GlideMark, Segmented, Skeleton, SkeletonRows, toast, useGlide } from '../../components/ui'
import { AgentMark } from '../../components/agent-mark'
import { JsonView } from '../../lib/json-view'
import { Markdown } from '../../lib/markdown'
import { prefersReducedMotion } from '../../lib/motion'
import { actorName, fmtDate, fmtRelative } from '../../lib/format'
import { Link, setQuery, useLocation } from '../../lib/router'
import { ARTIFACT_KIND, ARTIFACT_KIND_ORDER } from '../../lib/status'

function fileIcon(r: ArtifactListItem) {
  if (r.mediaType.startsWith('image/')) return ImageIcon
  if (r.mediaType.includes('json')) return FileJson
  if (r.mediaType.includes('markdown')) return FileText
  return FileCode2
}

const latest = (r: ArtifactListItem) => r.versions[r.versions.length - 1]!

function authorLabel(v: ArtifactListItem['versions'][number]) {
  return v.author.type === 'agent' ? v.author.role : actorName(v.author)
}

/**
 * 按 spec 类型分组（docs/design/19 §13）：需求 / 技术 / 测试 / 其他，组内按产物类型的流水线顺序。
 * "其他"兜底：没列在前三组里的类型（review、report、以后新增的 kind）都归到这里，保证每个产物都能看到、计数对得上。
 */
const SPEC_GROUPS: Array<{ id: string; label: string; kinds?: ArtifactKind[] }> = [
  { id: 'req', label: '需求', kinds: ['input', 'clarification', 'spec'] },
  { id: 'tech', label: '技术', kinds: ['design', 'contract', 'task', 'code-change', 'decision'] },
  { id: 'test', label: '测试', kinds: ['test-plan', 'case', 'script', 'evidence', 'verdict', 'defect'] },
  { id: 'other', label: '其他' },
]
const LISTED = new Set(SPEC_GROUPS.flatMap((g) => g.kinds ?? []))
const inGroup = (g: (typeof SPEC_GROUPS)[number], k: ArtifactKind) => (g.kinds ? g.kinds.includes(k) : !LISTED.has(k))
const kindRank = (k: ArtifactKind) => {
  const i = ARTIFACT_KIND_ORDER.indexOf(k)
  return i < 0 ? ARTIFACT_KIND_ORDER.length : i
}

/**
 * 核心文档：需求文档、技术方案、测试方案、报告——置顶常显，一眼找到；其余产物按组、按类型收起，要看再展开。
 * 一个需求能攒下几百个产物（REQ-003：证据 259、评审 93、用例 80），全部平铺时核心文档埋在里面找不到。
 */
const CORE_KINDS: ArtifactKind[] = ['spec', 'design', 'test-plan', 'report']
const CORE_NAME: Partial<Record<ArtifactKind, string>> = { spec: '需求文档', design: '技术方案', 'test-plan': '测试方案' }
const REPORT_NAME: Record<string, string> = { 'quality.md': '质量报告', 'impact.md': '影响面报告' }
function coreName(r: ArtifactListItem) {
  const file = r.path.split('/').pop() ?? r.path
  return r.title ?? (r.kind === 'report' ? REPORT_NAME[file] : CORE_NAME[r.kind]) ?? file
}
/** 类型里的产物不多于这个数时默认展开。 */
const OPEN_UP_TO = 3

/** "当前阶段产物"：由最近一次流水线运行里当前阶段的节点产出（任一版本）。 */
function currentStagePaths(detail: RequirementDetail, run?: RunDetail): Set<string> | undefined {
  if (!detail.stage || !run) return undefined
  const nodes = new Set(run.graph.nodes.filter((n) => n.stage === detail.stage).map((n) => n.id))
  const runId = run.run.runId
  return new Set(detail.artifacts.filter((r) => r.versions.some((v) => v.producedBy?.runId === runId && nodes.has(v.producedBy.nodeId))).map((r) => r.path))
}

function slotLabel(slot: string | undefined, kind: ArtifactKind): string {
  const key = (slot ?? kind) as ArtifactKind
  return ARTIFACT_KIND[key] ?? slot ?? ARTIFACT_KIND[kind]
}

export function ArtifactsTab({ id, detail, run, onChanged }: { id: string; detail?: RequirementDetail; run?: RunDetail; onChanged?: () => void }) {
  const { query } = useLocation()
  const scope = (query.get('scope') === 'stage' ? 'stage' : query.get('scope') === 'final' ? 'final' : 'all') as 'all' | 'final' | 'stage'
  const all = detail?.artifacts
  const stagePaths = useMemo(() => (detail ? currentStagePaths(detail, run) : undefined), [detail, run])
  const stageTitle = detail?.stages.find((s) => s.id === detail.stage)?.title
  const allFinalized = useMemo(() => (all ?? []).filter((r) => Boolean(r.final)), [all])
  const records = useMemo(() => {
    if (!all) return undefined
    if (scope === 'stage' && stagePaths) return all.filter((r) => stagePaths.has(r.path))
    if (scope === 'final') return all.filter((r) => Boolean(r.final))
    return all
  }, [all, scope, stagePaths])
  const finalized = useMemo(
    () => (records ?? []).filter((r) => Boolean(r.final)).sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.path.localeCompare(b.path)),
    [records],
  )
  const selectedPath = query.get('path') ?? finalized[0]?.path ?? records?.find((r) => r.kind === 'spec')?.path ?? records?.[0]?.path
  const core = useMemo(
    () => (records ?? []).filter((r) => !r.final && CORE_KINDS.includes(r.kind)).sort((a, b) => CORE_KINDS.indexOf(a.kind) - CORE_KINDS.indexOf(b.kind) || a.path.localeCompare(b.path)),
    [records],
  )
  const groups = useMemo(() => {
    if (!records) return []
    const rest = records.filter((r) => !r.final && !CORE_KINDS.includes(r.kind))
    return SPEC_GROUPS.map((g) => {
      const items = rest.filter((r) => inGroup(g, r.kind))
      const kinds = [...new Set(items.map((r) => r.kind))].sort((a, b) => kindRank(a) - kindRank(b))
      return { ...g, count: items.length, kinds: kinds.map((kind) => ({ kind, items: items.filter((r) => r.kind === kind) })) }
    }).filter((g) => g.count)
  }, [records])
  // 展开的类型：少的默认展开；选中的产物所在类型自动展开
  const [opened, setOpened] = useState<Set<ArtifactKind>>(() => new Set())
  const [closed, setClosed] = useState<Set<ArtifactKind>>(() => new Set())
  const selectedKind = records?.find((r) => r.path === selectedPath)?.kind
  const isOpen = (kind: ArtifactKind, count: number) => opened.has(kind) || ((count <= OPEN_UP_TO || kind === selectedKind) && !closed.has(kind))
  const toggle = (kind: ArtifactKind, open: boolean) => {
    setOpened((s) => { const n = new Set(s); if (open) n.add(kind); else n.delete(kind); return n })
    setClosed((s) => { const n = new Set(s); if (open) n.delete(kind); else n.add(kind); return n })
  }
  const [listRef, glide] = useGlide<HTMLElement>('.art-item.active')
  // 窄屏上列表和预览上下堆叠：点了产物把预览滚进视野，不然看起来像没反应
  const layoutRef = useRef<HTMLDivElement>(null)
  const pick = (path: string, version?: number) => {
    setQuery({ path, v: version ? String(version) : undefined })
    if (!window.matchMedia('(max-width: 720px)').matches) return
    requestAnimationFrame(() => layoutRef.current?.querySelector('.art-preview')?.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }))
  }
  const scopeOptions: Array<{ value: 'all' | 'final' | 'stage'; label: string }> = [
    { value: 'all', label: `全部 ${all?.length ?? 0}` },
    { value: 'final', label: `最终版 ${allFinalized.length}` },
    ...(stagePaths ? [{ value: 'stage' as const, label: `当前阶段 ${stagePaths.size}` }] : []),
  ]
  const scopeSwitch = all && (
    <div className="art-scope">
      <Segmented<'all' | 'final' | 'stage'>
        value={scope === 'stage' && !stagePaths ? 'all' : scope}
        onChange={(v) => setQuery({ scope: v === 'all' ? undefined : v, path: undefined, v: undefined })}
        options={scopeOptions}
      />
      {scope === 'stage' && stageTitle && <span className="art-scope-stage faint truncate">{stageTitle}</span>}
    </div>
  )

  if (!records)
    return (
      <div className="art-layout">
        <div className="card">
          <SkeletonRows rows={9} gap={12} />
        </div>
        <div className="card" style={{ padding: 24 }}>
          <Skeleton w="40%" h={18} />
          <Skeleton w="90%" h={11} style={{ marginTop: 20 }} />
          <Skeleton w="76%" h={11} style={{ marginTop: 10 }} />
          <Skeleton w="82%" h={11} style={{ marginTop: 10 }} />
        </div>
      </div>
    )
  if (records.length === 0 && scope === 'stage')
    return (
      <div className="art-layout">
        <nav className="card art-list" aria-label="产物列表">
          {scopeSwitch}
        </nav>
        <div className="card">
          <EmptyState icon={FolderOpen} title="当前阶段还没有产物" body={<>{stageTitle ?? '当前阶段'}的节点产出后会出现在这里；切回"全部"可以看之前阶段的产物。</>} />
        </div>
      </div>
    )
  if (records.length === 0 && scope === 'final')
    return (
      <div className="art-layout">
        <nav className="card art-list" aria-label="产物列表">
          {scopeSwitch}
        </nav>
        <div className="card">
          <EmptyState
            icon={BadgeCheck}
            title="还没有标记最终版文档"
            body="切回「全部」选中任意文档后点右上角「设为最终版」，后续节点上下文就会自动锁定消费这一版，不再被历史草稿干扰。"
            action={<button type="button" className="btn btn-sm btn-primary" onClick={() => setQuery({ scope: undefined })}>去全部产物里挑选</button>}
          />
        </div>
      </div>
    )
  if (records.length === 0)
    return (
      <div className="card">
        <EmptyState
          icon={FolderOpen}
          title="公共存放区还是空的"
          body="PRD、会议纪要、设计稿放进来以后，所有 Agent 都从这里取。把文件发到群聊，或者交给总管整理进来。"
          action={<Link to={`/req/${id}?tab=chat`} className="btn btn-sm">去群聊发文件</Link>}
          stewardAsk={`帮我把这个需求的 PRD 放进 ${id} 的公共存放区：`}
          stewardContext={[{ type: 'requirement', id, label: id }]}
        />
      </div>
    )
  const selected = records.find((r) => r.path === selectedPath) ?? records[0]!
  return (
    <div ref={layoutRef} className="art-layout">
      <nav ref={listRef} className={`card art-list${glide ? ' has-glide' : ''}`} aria-label="产物列表">
        <GlideMark glide={glide} className="art-glide" />
        {scopeSwitch}
        {finalized.length > 0 ? (
          <div className="art-final-group" aria-label="最终版文档">
            <div className="art-group-head art-final-head">
              <span>
                <BadgeCheck aria-hidden />
                最终版 · 下游上下文
              </span>
              <span className="num">{finalized.length}</span>
            </div>
            {finalized.map((r) => {
              const Icon = fileIcon(r)
              const fv = r.final!.version
              return (
                <button key={r.path} className={`art-item art-final-item${r.path === selected.path ? ' active' : ''}`} onClick={() => pick(r.path, fv)}>
                  <Icon className="art-item-icon" />
                  <span className="art-item-text">
                    <span className="art-item-title truncate">{coreName(r)}</span>
                    <span className="art-item-path truncate mono">
                      {slotLabel(r.final?.slot, r.kind)} · {r.path}
                    </span>
                  </span>
                  <span className="art-ver art-ver-final mono">v{fv}</span>
                </button>
              )
            })}
          </div>
        ) : (
          scope === 'all' && (
            <div className="art-final-hint">
              <BadgeCheck aria-hidden />
              <span>尚未指定最终版：选中文档点「设为最终版」，后续节点上下文将自动锁定消费该版。</span>
            </div>
          )
        )}
        {core.length > 0 && (
          <div className="art-core-group" aria-label="核心文档草稿">
            <div className="art-group-head art-core-head">
              <span>
                <Star aria-hidden />
                核心文档
              </span>
              <span className="num">{core.length}</span>
            </div>
            {core.map((r) => {
              const Icon = fileIcon(r)
              const v = latest(r)
              return (
                <button key={r.path} className={`art-item art-core${r.path === selected.path ? ' active' : ''}`} onClick={() => pick(r.path)}>
                  <Icon className="art-item-icon" />
                  <span className="art-item-text">
                    <span className="art-item-title truncate">{coreName(r)}</span>
                    <span className="art-item-path truncate mono">{r.path}</span>
                  </span>
                  <span className={`art-ver mono${r.versions.length > 1 ? ' multi' : ''}`}>v{v.version}</span>
                </button>
              )
            })}
          </div>
        )}
        {groups.map((g) => (
          <div key={g.id} className="art-group">
            <div className="art-group-head">
              <span>{g.label}</span>
              <span className="num">{g.count}</span>
            </div>
            {g.kinds.map(({ kind, items }) => {
              const open = isOpen(kind, items.length)
              return (
                <div key={kind} className="art-kind">
                  <button type="button" className="art-kind-head" aria-expanded={open} onClick={() => toggle(kind, !open)}>
                    <ChevronRight className="art-kind-chev" aria-hidden />
                    <span className="truncate">{ARTIFACT_KIND[kind]}</span>
                    <span className="num faint">{items.length}</span>
                  </button>
                  {open &&
                    items.map((r) => {
                      const Icon = fileIcon(r)
                      const v = latest(r)
                      return (
                        <button key={r.path} className={`art-item art-item-nested${r.path === selected.path ? ' active' : ''}`} onClick={() => pick(r.path)}>
                          <Icon className="art-item-icon" />
                          <span className="art-item-text">
                            <span className="art-item-title truncate">{r.title ?? r.path.split('/').pop()}</span>
                            <span className="art-item-path truncate mono">{r.path}</span>
                          </span>
                          <span className={`art-ver mono${r.versions.length > 1 ? ' multi' : ''}`}>v{v.version}</span>
                        </button>
                      )
                    })}
                </div>
              )
            })}
          </div>
        ))}
      </nav>
      <ArtifactPreview key={selected.path} reqId={id} record={selected} onChanged={onChanged} />
    </div>
  )
}

function VersionMenu({ record, version, onPick }: { record: ArtifactListItem; version: number; onPick: (v: number) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  const isLatest = version === latest(record).version
  const isFinal = record.final?.version === version
  return (
    <div className="ver-menu" ref={ref}>
      <button className="btn btn-sm" onClick={() => setOpen((o) => !o)}>
        <GitCommitHorizontal />
        <span className="mono">v{version}</span>
        <span className="faint">{isFinal ? '最终版' : isLatest ? '最新' : `共 ${record.versions.length} 版`}</span>
        <ChevronDown />
      </button>
      {open && (
        <div className="ver-pop fade-in">
          <div className="ver-pop-head">版本历史 · {record.versions.length}</div>
          {[...record.versions].reverse().map((v) => (
            <button key={v.version} className={`ver-row${v.version === version ? ' on' : ''}`} onClick={() => (onPick(v.version), setOpen(false))}>
              <span className="ver-row-v mono">v{v.version}</span>
              <span className="ver-row-body">
                <span className="ver-row-top">
                  <span className={`ver-author ${v.author.type}`}>{authorLabel(v)}</span>
                  {record.final?.version === v.version && <span className="chip art-final-chip-sm">最终版</span>}
                  <span className="faint">{fmtDate(v.createdAt)}</span>
                </span>
                <span className="ver-row-reason">{v.reason ?? '—'}</span>
                {v.producedBy && <span className="ver-row-node mono">{v.producedBy.nodeId}</span>}
              </span>
              {v.version === version && <Check className="ver-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 产物预览。默认用地址里的 ?v= / ?path= 选版本、跳溯源；放在别处（Solo 焦点面板）时由调用方接管：
 * version 为当前版本（缺省最新），onVersion 换版本，onOpen 打开溯源里的另一个产物。
 */
export function ArtifactPreview({ reqId, record, version: chosen, onVersion, onOpen, onChanged }: {
  reqId: string
  record: ArtifactListItem
  version?: number
  onVersion?: (v: number | undefined) => void
  onOpen?: (path: string, version?: number) => void
  onChanged?: () => void
}) {
  const ds = useSource()
  const { query } = useLocation()
  const pickVersion = onVersion ?? ((v: number | undefined) => setQuery({ v: v === undefined ? undefined : String(v) }))
  const open = onOpen ?? ((path: string, v?: number) => setQuery({ path, v: v ? String(v) : undefined }))
  const requestedVersion = onVersion ? chosen : Number(query.get('v'))
  const version = requestedVersion || record.final?.version || latest(record).version
  const ver = record.versions.find((v) => v.version === version) ?? latest(record)
  const content = useAsync((s) => s.artifact(reqId, record.path, ver.version), [reqId, record.path, ver.version])
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [reason, setReason] = useState('')
  const [impact, setImpact] = useState<'semantic' | 'cosmetic'>('semantic')
  const [saving, setSaving] = useState(false)
  const [markingFinal, setMarkingFinal] = useState(false)
  const [result, setResult] = useState<ArtifactEditResponse | null>(null)
  const [finalResult, setFinalResult] = useState<ArtifactFinalResponse | null>(null)
  const [viewMode, setViewMode] = useState<'body' | 'diff'>('body')
  const diffQuery = useAsync(
    (s) => (viewMode === 'diff' && record.versions.length > 1 ? s.artifactDiff(reqId, record.path, undefined, ver.version) : Promise.resolve(null)),
    [viewMode, reqId, record.path, ver.version, record.versions.length],
  )
  const derived = content.data?.derivedFrom ?? []
  const image = record.mediaType.startsWith('image/')
  const isViewingFinal = record.final?.version === ver.version
  const finalSlotText = slotLabel(record.final?.slot, record.kind)
  const visibleTags = record.tags.filter((t) => t !== 'final')

  function startEdit() {
    setDraft(content.data?.content ?? '')
    setReason('')
    setImpact('semantic')
    setEditing(true)
    setResult(null)
  }
  async function save() {
    setSaving(true)
    try {
      const res = await ds.editArtifact(reqId, record.path, { content: draft, reason: reason.trim(), impact })
      setResult(res)
      setEditing(false)
      pickVersion(res.version)
      onChanged?.()
      toast(`已保存为 v${res.version}`, {
        body: record.final
          ? `已生成草稿 v${res.version}；下游节点仍在使用最终版 v${record.final.version}，确认后点「设为最终版」生效。`
          : res.staleNodes.length ? `${res.staleNodes.length} 个节点因此过期，需要重跑。` : '没有节点读过这个产物。',
        tone: res.staleNodes.length ? 'stale' : 'success',
      })
      invalidate()
    } catch (e) {
      toast('保存失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setSaving(false)
    }
  }
  async function markFinal(targetVersion: number | null) {
    if (markingFinal) return
    setMarkingFinal(true)
    try {
      const res = await ds.setArtifactFinal(reqId, record.path, {
        version: targetVersion,
        slot: record.final?.slot ?? record.kind,
        reason: targetVersion === null ? `取消 ${record.path} 的最终版标记` : `将 ${record.path} v${targetVersion} 设为「${finalSlotText}」最终版`,
      })
      setFinalResult(res)
      if (targetVersion !== null) pickVersion(targetVersion)
      onChanged?.()
      invalidate()
      if (targetVersion === null) {
        toast('已取消最终版标记', { body: `${record.path} 恢复为普通产物` })
      } else {
        const demotedText = res.demoted.length ? `；已自动取消同槽位旧最终版 ${res.demoted.map((d) => `${d.path}@v${d.previousVersion}`).join('、')}` : ''
        const staleText = res.staleNodes.length ? `；${res.staleNodes.length} 个下游节点已标为过期` : ''
        toast(`已将 v${targetVersion} 设为最终版`, {
          body: `后续节点上下文将锁定消费「${finalSlotText}」最终版 v${targetVersion}${demotedText}${staleText}`,
          tone: res.staleNodes.length ? 'stale' : 'success',
        })
      }
    } catch (e) {
      toast('更新最终版失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setMarkingFinal(false)
    }
  }

  return (
    <section className="card art-preview">
      <div className="art-head">
        <div className="art-head-main">
          <div className="art-head-title">
            <span className="truncate">{record.title ?? record.path}</span>
            {ARTIFACT_KIND[record.kind] !== (record.title ?? record.path) && <span className="chip">{ARTIFACT_KIND[record.kind]}</span>}
            {isViewingFinal && (
              <span
                className="chip art-final-badge"
                title={`已锁定为「${finalSlotText}」最终版（v${ver.version}），由 ${actorName(record.final!.markedBy)} 于 ${fmtDate(record.final!.markedAt)} 标记；后续节点上下文优先消费此版本`}
              >
                <BadgeCheck aria-hidden />
                最终版 · v{ver.version}
              </span>
            )}
            {visibleTags.map((t) => (
              <span key={t} className="chip art-tag">
                {t}
              </span>
            ))}
          </div>
          <button className="art-path mono" title="复制路径" onClick={() => void navigator.clipboard?.writeText(record.path).then(() => toast('已复制路径', { body: record.path }))}>
            {record.path}
            <Copy />
          </button>
        </div>
        <div className="art-head-actions">
          <VersionMenu record={record} version={ver.version} onPick={(v) => pickVersion(v === latest(record).version && !record.final ? undefined : v)} />
          {!editing && (
            isViewingFinal ? (
              <button type="button" className="btn btn-sm" disabled={markingFinal} onClick={() => void markFinal(null)} title="取消最终版标记，后续节点将回退到读取最新版本">
                取消最终版
              </button>
            ) : (
              <button type="button" className="btn btn-sm btn-final" disabled={markingFinal} onClick={() => void markFinal(ver.version)} title={`将 v${ver.version} 设为「${finalSlotText}」最终版，供后续节点上下文锁定消费`}>
                <BadgeCheck />
                设为最终版
              </button>
            )
          )}
          {!image && !editing && record.versions.length > 1 && (
            <button
              type="button"
              className={`btn btn-sm${viewMode === 'diff' ? ' btn-primary' : ''}`}
              onClick={() => setViewMode((m) => (m === 'body' ? 'diff' : 'body'))}
              title="查看与上一版本的行级修订对比"
            >
              <FileDiff />
              {viewMode === 'diff' ? '返回正文' : '修订对比'}
            </button>
          )}
          {!image && !editing && (
            <button className="btn btn-sm" onClick={startEdit} disabled={!content.data}>
              <Pencil />
              编辑
            </button>
          )}
        </div>
      </div>

      <div className="art-meta">
        <span className="art-meta-item">
          {ver.author.type === 'agent' ? <AgentMark state="idle" role={ver.author.role} size={16} /> : <Avatar name={authorLabel(ver)} id={ver.author.type === 'human' ? ver.author.id : undefined} size={16} />}
          <b>{authorLabel(ver)}</b>
          {ver.author.type === 'agent' && <span className="faint mono">{ver.author.harness}</span>}
        </span>
        <span className="art-meta-item" title={ver.createdAt}>
          {fmtRelative(ver.createdAt)}
        </span>
        {ver.reason && <span className="art-meta-item art-reason">“{ver.reason}”</span>}
        {ver.producedBy && (
          <Link className="art-meta-item art-node mono" to={`/run/${ver.producedBy.runId}?node=${encodeURIComponent(ver.producedBy.nodeId)}`}>
            ← {ver.producedBy.nodeId}
          </Link>
        )}
        <span style={{ flex: 1 }} />
        <span className="art-meta-item mono faint" title={ver.sha256}>
          sha {ver.sha256.slice(0, 10)}
        </span>
        <span className="art-meta-item mono faint">{ver.size < 1024 ? `${ver.size} B` : `${(ver.size / 1024).toFixed(1)} KB`}</span>
      </div>
      {record.final && !isViewingFinal && (
        <div className="art-final-banner" role="status">
          <BadgeCheck aria-hidden />
          <span>
            当前查看的是 <b className="mono">v{ver.version}</b>（非最终版）；下游节点上下文当前锁定使用最终版 <b className="mono">v{record.final.version}</b>。
          </span>
          <span className="art-final-banner-actions">
            <button type="button" className="btn btn-sm" onClick={() => pickVersion(record.final!.version)}>
              查看最终版 v{record.final.version}
            </button>
            <button type="button" className="btn btn-sm btn-final" disabled={markingFinal} onClick={() => void markFinal(ver.version)}>
              将 v{ver.version} 设为最终版
            </button>
          </span>
        </div>
      )}
      {derived.length > 0 && (
        <div className="art-derived">
          <span className="faint">溯源</span>
          {derived.map((d) => (
            <button key={`${d.path}@${d.version}`} className="chip mono" onClick={() => open(d.path, d.version)}>
              {d.path}
              {d.version ? `@v${d.version}` : ''}
            </button>
          ))}
        </div>
      )}

      {(result || (finalResult && finalResult.staleNodes.length > 0)) && (
        <div className={`callout ${(result?.staleNodes.length ?? finalResult?.staleNodes.length ?? 0) ? 'stale' : 'ok'} fade-in`}>
          {(result?.staleNodes.length ?? finalResult?.staleNodes.length ?? 0) ? <TriangleAlert /> : <Check />}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="callout-title">
              {result
                ? `已保存为 v${result.version}${record.final ? `（草稿；下游仍使用最终版 v${record.final.version}）` : result.staleNodes.length ? ` · ${result.staleNodes.length} 个节点读过旧版本，已标记为过期` : ' · 没有节点受影响'}`
                : `最终版已更新 · ${finalResult!.staleNodes.length} 个下游节点读过旧版本，已标记为过期`}
            </div>
            {(result?.staleNodes.length || finalResult?.staleNodes.length) ? (
              <div className="callout-chips">
                {(result?.staleNodes ?? finalResult?.staleNodes ?? []).map((n) => (
                  <Link key={`${n.runId}/${n.nodeId}`} to={`/run/${n.runId}?node=${encodeURIComponent(n.nodeId)}`} className="chip mono stale-chip">
                    {n.nodeId}
                  </Link>
                ))}
              </div>
            ) : null}
          </div>
          <button className="btn btn-ghost btn-sm btn-icon" onClick={() => (setResult(null), setFinalResult(null))} aria-label="关闭">
            <X />
          </button>
        </div>
      )}

      <div key={ver.version} className="art-body">
        {editing ? (
          <div className="art-editor">
            <textarea className="textarea mono" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
            <div className="art-editor-foot">
              <Segmented<'semantic' | 'cosmetic'>
                value={impact}
                onChange={setImpact}
                options={[
                  { value: 'semantic', label: '语义修改' },
                  { value: 'cosmetic', label: '措辞调整' },
                ]}
              />
              <input className="input" placeholder="修改原因（必填，进审计日志）" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
              <button className="btn" onClick={() => setEditing(false)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={saving || !reason.trim() || draft === content.data?.content} onClick={save}>
                保存为 v{latest(record).version + 1}
              </button>
            </div>
            <div className="art-editor-hint faint">
              {record.final
                ? `当前已锁定最终版 v${record.final.version}：保存会创建草稿 v${latest(record).version + 1}，暂不影响下游；确认定稿后再点击「设为最终版」。`
                : impact === 'semantic'
                  ? '保存后，读过这个产物的节点及其下游会被标记为"过期"，由你决定是否重跑。'
                  : '措辞调整只改表述、不改含义：下游节点不会过期，但已有审批会提示"审批对象已更新"。'}
            </div>
          </div>
        ) : content.error ? (
          <ErrorState error={content.error} onRetry={content.reload} />
        ) : !content.data ? (
          <div style={{ display: 'grid', gap: 10 }}>
            <Skeleton w="45%" h={18} />
            <Skeleton w="92%" h={11} style={{ marginTop: 8 }} />
            <Skeleton w="80%" h={11} />
            <Skeleton w="86%" h={11} />
          </div>
        ) : viewMode === 'diff' ? (
          diffQuery.error ? (
            <ErrorState error={diffQuery.error} onRetry={diffQuery.reload} />
          ) : !diffQuery.data ? (
            <Skeleton w="100%" h={180} />
          ) : (
            <div className="art-diff-view">
              <div className="art-meta" style={{ marginBottom: 8 }}>
                <span className="chip mono">
                  v{diffQuery.data.fromVersion} → v{diffQuery.data.toVersion}
                </span>
                <span className="chip">+{diffQuery.data.added}</span>
                <span className="chip">−{diffQuery.data.removed}</span>
                {diffQuery.data.annotations.some((a) => a.status === 'outdated') && (
                  <span className="chip">含 {diffQuery.data.annotations.filter((a) => a.status === 'outdated').length} 条已过期历史批注</span>
                )}
              </div>
              <pre className="json-view mono" style={{ whiteSpace: 'pre-wrap' }}>
                {diffQuery.data.lines.map((line, idx) => (
                  <div
                    key={idx}
                    style={{
                      background:
                        line.kind === 'add'
                          ? 'color-mix(in oklch, var(--ok, #16a34a) 14%, transparent)'
                          : line.kind === 'del'
                            ? 'color-mix(in oklch, var(--danger, #dc2626) 14%, transparent)'
                            : undefined,
                      padding: '0 6px',
                    }}
                  >
                    <span className="faint" style={{ display: 'inline-block', width: 42 }}>
                      {line.kind === 'del' ? line.oldLine : line.newLine}
                    </span>
                    <span style={{ display: 'inline-block', width: 14 }}>
                      {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                    </span>
                    {line.text}
                  </div>
                ))}
              </pre>
            </div>
          )
        ) : image ? (
          <div className="art-image">
            <img alt={record.title ?? record.path} src={`data:${content.data.mediaType};base64,${content.data.content}`} />
          </div>
        ) : record.mediaType.includes('json') ? (
          <JsonView source={content.data.content} />
        ) : record.mediaType.includes('markdown') ? (
          <Markdown source={content.data.content} />
        ) : (
          <pre className="json-view">{content.data.content}</pre>
        )}
      </div>
      <Comments reqId={reqId} path={record.path} version={ver.version} />
    </section>
  )
}

function kindTag(kind?: ArtifactComment['kind']): string | undefined {
  if (kind === 'redline') return '红线删除'
  if (kind === 'replace') return '替换建议'
  if (kind === 'question') return '待澄清'
  return undefined
}

function Comments({ reqId, path, version }: { reqId: string; path: string; version: number }) {
  const ds = useSource()
  const q = useAsync((s) => s.comments(reqId, path), [reqId, path])
  const [text, setText] = useState('')
  const [kind, setKind] = useState<'comment' | 'redline' | 'replace'>('comment')
  const [quote, setQuote] = useState('')
  const [replacement, setReplacement] = useState('')
  const [submitting, setSubmitting] = useState(false)

  function captureSelection() {
    const sel = window.getSelection?.()?.toString().trim()
    if (sel) setQuote(sel.slice(0, 300))
  }

  async function add(dispatchLead = false) {
    if (!text.trim() || submitting) return
    setSubmitting(true)
    try {
      const anchor = quote.trim() ? { scope: 'artifact' as const, path, version, quote: quote.trim() } : undefined
      if (dispatchLead) {
        const res = await ds.submitAnnotationBatch(reqId, {
          items: [{ path, version, body: text.trim(), kind, anchor, ...(kind === 'replace' ? { replacement } : {}) }],
          target: { kind: 'lead' },
        })
        toast(res.dispatchedTo === 'lead' ? '已派发给需求 Lead' : '批注已留痕，未派发 Lead', { body: `批次 ${res.batchId} 已记录到需求群`, tone: 'success' })
      } else {
        await ds.addComment(reqId, {
          path,
          version,
          body: text.trim(),
          kind,
          anchor,
          ...(kind === 'replace' ? { replacement } : {}),
        })
      }
      setText('')
      setQuote('')
      setReplacement('')
      q.reload()
    } catch (e) {
      toast('提交批注失败', { body: (e as Error).message, tone: 'failed' })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="art-comments">
      <div className="art-comments-head">
        <MessageSquare />
        行内批注与评论
        <span className="faint num">{q.data?.length ?? 0}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-ghost btn-sm" onClick={captureSelection} title="捕获当前在上方文档里划选的文本作为锚点摘录">
          <BookOpen />
          带入划选原文
        </button>
      </div>
      {q.data?.map((c) => (
        <div key={c.id} className={`comment${c.resolved ? ' resolved' : ''}`}>
          {c.author.type === 'agent' ? <AgentMark state="idle" role={c.author.role} size={22} /> : <Avatar name={actorName(c.author)} id={c.author.type === 'human' ? c.author.id : undefined} size={22} />}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="comment-head">
              <b>{actorName(c.author)}</b>
              <span className="chip mono">v{c.version}</span>
              {kindTag(c.kind) && <span className="chip">{kindTag(c.kind)}</span>}
              {c.anchorStatus === 'outdated' && <span className="chip">锚点已过期</span>}
              {c.resolved && <span className="chip">已解决</span>}
              <span className="faint">{fmtRelative(c.createdAt)}</span>
            </div>
            {c.anchor?.quote && (
              <div className="faint mono" style={{ fontSize: 12, margin: '4px 0', textDecoration: c.kind === 'redline' ? 'line-through' : undefined }}>
                “{c.anchor.quote}”
              </div>
            )}
            <div className="comment-body">{c.body}</div>
            {c.kind === 'replace' && c.replacement !== undefined && (
              <div className="mono" style={{ fontSize: 12, marginTop: 4 }}>
                → 建议替换为：{c.replacement}
              </div>
            )}
          </div>
        </div>
      ))}
      <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Segmented<'comment' | 'redline' | 'replace'>
            value={kind}
            onChange={setKind}
            options={[
              { value: 'comment', label: '批注' },
              { value: 'redline', label: '红线删除' },
              { value: 'replace', label: '替换建议' },
            ]}
          />
          <input className="input mono" style={{ flex: 1, minWidth: 160 }} placeholder="原文摘录锚点（可选，点击右上「带入划选原文」）" value={quote} onChange={(e) => setQuote(e.target.value)} />
        </div>
        {kind === 'replace' && (
          <input className="input mono" placeholder="建议替换后的文本…" value={replacement} onChange={(e) => setReplacement(e.target.value)} />
        )}
        <div className="comment-new">
          <input className="input" placeholder={`针对 v${version} 写下修改意见…`} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add(false)} />
          <button type="button" className="btn btn-sm" disabled={!text.trim() || submitting} onClick={() => void add(true)} title="写入批注并直接发送到需求群让 Lead 修订">
            回灌 Lead
          </button>
          <button type="button" className="btn btn-icon" disabled={!text.trim() || submitting} onClick={() => void add(false)} aria-label="发送">
            <Send />
          </button>
        </div>
      </div>
    </div>
  )
}
