import { useState } from 'react'
import { ChevronDown, History, X } from 'lucide-react'
import type { Digest } from '@meshonal/core'
import { useAsync, useSource } from '../../api'
import { markDigestSeen, peekDigest } from '../../components/steward/digest-session'
import { fmtRelative } from '../../lib/format'
import { Link, useLocation } from '../../lib/router'

const SEEN_KEY = 'meshonal.digest.seen'

function readSeen(space: string): string | undefined {
  try {
    return window.localStorage.getItem(`${SEEN_KEY}:${space}`) ?? undefined
  } catch {
    return undefined
  }
}
function writeSeen(space: string, id: string) {
  try {
    window.localStorage.setItem(`${SEEN_KEY}:${space}`, id)
  } catch {
    /* 隐私模式：下次打开还会显示，不影响使用 */
  }
}

const PROGRESS_WORD: Record<Digest['progress'][number]['kind'], string> = {
  created: '新建',
  started: '开始运行',
  stage: '阶段推进',
  delivered: '已交付',
  failed: '失败',
  blocked: '阻塞',
}

/**
 * 首页「上次来过之后」：只说进展。要人处理的事、风险都在上面的待办里，这里不再重复列。
 * 没有新进展或已经看过就不出现；「知道了」只在本机记住这一份，下次有新进展再出现。
 */
export function SinceStrip() {
  const ds = useSource()
  const { spaceId: prefix } = useLocation()
  // 默认空间的地址不带 /s/ 前缀：用当前空间的真实 id
  const sq = useAsync((d) => (prefix ? Promise.resolve(prefix) : d.space().then((s) => s.id)), [prefix ?? ''])
  const space = sq.data ?? ''
  const q = useAsync((d) => (space ? peekDigest(d, space) : Promise.resolve(undefined)), [space])
  const [seenBy, setSeen] = useState<Record<string, string | undefined>>({})
  const [open, setOpen] = useState(false)
  const digest = q.data
  const progress = digest?.progress ?? []
  const seen = space in seenBy ? seenBy[space] : readSeen(space)
  if (!digest || !progress.length || seen === digest.id) return null

  const click = (what: string) => void ds.reportProductEvent({ type: 'digest.click', feature: 'steward.digest', detail: { what } }).catch(() => undefined)
  // 看了（展开 / 知道了）才标已读；digest.open 由服务端在标已读时记，页面不重复上报
  const markSeen = () => markDigestSeen(ds, digest.id, space)
  const dismiss = () => {
    markSeen()
    writeSeen(space, digest.id)
    setSeen((cur) => ({ ...cur, [space]: digest.id }))
  }
  const latest = progress[0]!
  return (
    <section className="home-since" aria-label="上次来过之后的进展">
      <div className="home-since-head">
        <History aria-hidden />
        <span className="home-since-title">上次来过之后{digest.since && <span className="faint">（{fmtRelative(digest.since)}）</span>}</span>
        <span className="home-since-latest truncate">{progress.length} 项进展，最近：{latest.title} {PROGRESS_WORD[latest.kind]}</span>
        <button type="button" className="btn btn-sm btn-ghost" aria-expanded={open} onClick={() => (setOpen((v) => !v), click('expand'), markSeen())}>
          {open ? '收起' : '展开'}
          <ChevronDown className="solo-chev" data-open={open || undefined} aria-hidden />
        </button>
        <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={dismiss} aria-label="知道了" title="知道了">
          <X aria-hidden />
        </button>
      </div>
      <div className="expand" data-open={open} inert={!open}>
        <div>
          <ul className="home-since-list">
            {progress.map((p) => (
              <li key={`${p.requirementId}-${p.kind}-${p.at}`}>
                <Link to={p.href} className="home-since-item" onClick={() => click('progress')}>
                  <span className="home-since-word">{PROGRESS_WORD[p.kind]}</span>
                  <span className="truncate">{p.from && p.to ? `${p.title}：${p.from} → ${p.to}` : p.title}</span>
                  <span className="faint num">{p.more ? `另 ${p.more} 条 · ` : ''}{fmtRelative(p.at)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  )
}
