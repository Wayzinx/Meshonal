import { waitWord } from '@meshonal/core/dispatch'
import { PHASE_LABEL, requirementPhase, type RequirementPhase } from '@meshonal/core/outcome'
import type { NodeStatus, RequirementSummary, StageProgress, StageStatus, StewardEntitySnapshot, StewardStageStatus, StewardTone } from '@meshonal/core'

const STAGE: Record<StageStatus, StewardStageStatus> = { todo: 'todo', running: 'running', done: 'done', failed: 'failed', waiting_human: 'waiting' }
const NODE_WORD: Partial<Record<NodeStatus, string>> = { running: '在跑', waiting_human: '等人', failed: '失败', blocked: '阻塞', stale: '已过期' }
const NODE_TONE: Partial<Record<NodeStatus, StewardTone>> = { running: 'running', waiting_human: 'waiting', failed: 'failed', blocked: 'failed', stale: 'stale' }

export const stageCells = (stages: StageProgress[]) => stages.map((s) => ({ label: s.title, status: STAGE[s.status] }))

const PHASE_TONE: Partial<Record<RequirementPhase, StewardTone>> = { draft: 'neutral', archived: 'neutral', delivered: 'success', review: 'waiting', interrupted: 'stale' }

/**
 * 需求的人话状态，与服务端快照同一口径（core/steward/entity.ts requirementSnapshot）：
 * 归档、交付、未开始、待验收、已中断直接说结论，准出没过的跟着一起说；其余说在哪个阶段、在干什么。
 */
export function requirementLook(r: RequirementSummary): Omit<StewardEntitySnapshot, 'at'> {
  const stages = stageCells(r.stages)
  const stage = r.stages.find((s) => s.status !== 'done')
  const where = stage ? `${stage.title} · ` : ''
  const waiting = r.pendingAttention
  const base = { title: r.title, stages, summary: waiting ? `${waiting} 件等你决定` : undefined }
  const phase = requirementPhase(r), tone = PHASE_TONE[phase]
  const release = r.outcome?.release && r.outcome.release.verdict !== 'pass' ? r.outcome.release.label : undefined
  if (tone) return { ...base, status: [PHASE_LABEL[phase], release].filter(Boolean).join(' · '), tone }
  if (waiting) return { ...base, status: `${where}等你决定`, tone: 'waiting' }
  if (r.current?.waiting) return { ...base, status: `${where}${r.current.title}${waitWord(r.current.waiting)}`, tone: r.current.waiting.kind === 'slot' ? 'neutral' : 'waiting' }
  if (r.current && NODE_WORD[r.current.status]) return { ...base, status: `${where}${r.current.title}${NODE_WORD[r.current.status]}`, tone: NODE_TONE[r.current.status] ?? 'running' }
  if (phase === 'blocked') return { ...base, status: `${where}失败`, tone: 'failed' }
  return { ...base, status: stage ? `${stage.title} · 进行中` : '进行中', tone: 'running' }
}
