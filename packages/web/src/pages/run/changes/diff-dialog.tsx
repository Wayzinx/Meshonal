import { useState } from 'react'
import { BookOpen } from 'lucide-react'
import type { GuidedReviewGuide, NodeChanges } from '@meshonal/core'
import { useAsync, useSource } from '../../../api'
import { Dialog, ErrorState, Skeleton, toast } from '../../../components/ui'
import { DiffView } from '../../workflow/collab/diff-view'
import { parseUnifiedDiff } from '../../workflow/collab/line-diff'
import { DeltaBar } from './changes-card'

/** 把多文件统一 diff 按 `--- a/<path>` 切开。 */
function splitPatch(patch: string): Array<{ path: string; body: string }> {
  const out: Array<{ path: string; body: string }> = []
  for (const part of patch.split(/^(?=--- (?:a\/)?)/m)) {
    const m = /^--- (?:a\/)?(.+)\n\+\+\+ (?:b\/)?(.+)\n/.exec(part)
    if (m) out.push({ path: m[2] === '/dev/null' ? m[1]! : m[2]!, body: part })
    else if (part.trim()) out.push({ path: '', body: part })
  }
  return out
}

const TIER_LABEL = { core: '核心逻辑', effects: '影响面', glue: '测试与胶水' } as const

function DiffBody({ runId, nodeId, path, files }: { runId: string; nodeId: string; path?: string; files: NodeChanges['files'] }) {
  const ds = useSource()
  const q = useAsync((s) => s.nodeDiff(runId, nodeId, path), [runId, nodeId, path ?? ''])
  const [guide, setGuide] = useState<GuidedReviewGuide | null>(null)
  const [guiding, setGuiding] = useState(false)
  const [activeChapter, setActiveChapter] = useState<string | null>(null)

  async function toggleGuide() {
    if (guide) {
      setGuide(null)
      setActiveChapter(null)
      return
    }
    setGuiding(true)
    try {
      const res = await ds.guidedReview(runId, nodeId)
      setGuide(res)
      setActiveChapter(res.chapters[0]?.id ?? null)
    } catch (error) {
      toast('章节导读生成失败', { body: (error as Error).message, tone: 'failed' })
    } finally {
      setGuiding(false)
    }
  }

  if (q.error) return <ErrorState error={q.error} onRetry={q.reload} />
  if (!q.data) return <Skeleton h={220} />
  const parts = splitPatch(q.data.patch)
  if (!parts.length) return <p className="faint">没有可显示的 diff。</p>
  const selectedChapter = guide?.chapters.find((c) => c.id === activeChapter)
  const chapterPaths = selectedChapter ? new Set(selectedChapter.hunks.map((h) => h.path)) : undefined
  const visibleParts = chapterPaths && chapterPaths.size > 0 ? parts.filter((p) => chapterPaths.has(p.path)) : parts

  return (
    <div className="chg-diffs">
      {!path && parts.length > 1 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
          <button type="button" className={`btn btn-sm${guide ? ' btn-primary' : ''}`} disabled={guiding} aria-busy={guiding} onClick={() => void toggleGuide()}>
            <BookOpen />
            {guide ? '关闭章节导读' : '章节导读（Guided Review）'}
          </button>
          {guide && <span className="faint">{guide.overview}</span>}
        </div>
      )}
      {guide && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          {guide.chapters.map((ch) => (
            <button
              key={ch.id}
              type="button"
              className={`btn btn-sm${activeChapter === ch.id ? ' btn-primary' : ''}`}
              onClick={() => setActiveChapter(ch.id)}
              title={ch.summary}
            >
              <span>{TIER_LABEL[ch.tier]}</span>
              <span>· {ch.title}</span>
            </button>
          ))}
        </div>
      )}
      {selectedChapter && (
        <div className="callout ok" style={{ marginBottom: 10 }}>
          <div>
            <div className="callout-title">{selectedChapter.title}</div>
            <div className="faint">{selectedChapter.summary}</div>
          </div>
        </div>
      )}
      {visibleParts.map((p) => {
        const f = files.find((x) => x.path === p.path)
        return (
          <section key={p.path || 'patch'} className="chg-diff">
            {visibleParts.length > 1 && (
              <header className="chg-diff-head">
                <span className="mono truncate">{p.path}</span>
                {f && <DeltaBar add={f.add} del={f.del} />}
              </header>
            )}
            <DiffView rows={parseUnifiedDiff(p.body)} label={`${p.path} 的改动`} />
          </section>
        )
      })}
    </div>
  )
}

export function DiffDialog({ open, onClose, runId, nodeId, path, files }: { open: boolean; onClose: () => void; runId: string; nodeId: string; path?: string; files: NodeChanges['files'] }) {
  const f = path ? files.find((x) => x.path === path) : undefined
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      title={path ? <span className="mono">{path}</span> : '本节点的全部改动'}
      description={f ? (f.scope === 'repo' ? `仓库 ${f.repo ?? ''}：相对节点开始前的提交` : `存放区：v${f.from ?? 0} → v${f.to}`) : `${files.length} 个文件，相对节点开始前的状态`}
    >
      {open && <DiffBody runId={runId} nodeId={nodeId} path={path} files={files} />}
    </Dialog>
  )
}
