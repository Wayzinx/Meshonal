import type { Risk, NodeScorecard, QualityStatus } from '../api.js'
import type { AttentionItem, ProjectStores } from '../interfaces.js'
import type { EventEnvelope, EventPayloads, Requirement, RunState } from '../types.js'
import { listDefects } from '../defects/index.js'
import { scorecards } from '../eval/scorecards.js'
import { qualityStatus } from '../quality/index.js'
import { budgetUsage } from '../util/budget.js'
import { stewardLinks } from '../steward/links.js'
import { runLiveness } from '../engine/lease.js'
import { runEventsOf, runLastEventAt } from './run-digest.js'

const RISK_EVENT_TYPES = ['harness.usage', 'retry.suppressed', 'review.exhausted', 'gate.result'] as const

export type ComputedRisk = Omit<Risk, 'state'>
export interface RiskThresholds { waitingMediumMs?: number; waitingHighMs?: number; stalledMs?: number; budgetMedium?: number; budgetHigh?: number; deadlineRatio?: number }
export interface RiskSnapshot {
  requirements: Requirement[]
  /**
   * lastAt：最后一条事件的时间；给了就不必把全部事件传进来（events 可以只是风险要用的那几类）。
   * interrupted：状态还是 running，但执行它的进程已经退出。
   */
  runs: Array<{ run: RunState; events: EventEnvelope[]; lastAt?: string; interrupted?: boolean }>
  attention: AttentionItem[]
  defects?: Array<{ id: string; requirementId: string; title: string }>
  scorecards?: NodeScorecard[]
  quality?: QualityStatus
}
/** 同一条流程后来又跑过，或需求的主运行开始得更晚：这次运行留下的问题已经是历史，不再叫人处理。 */
function supersededRuns({ runs, requirements }: RiskSnapshot): Set<string> {
  const primary = new Set(requirements.map((req) => req.primaryRunId))
  const latest = new Map<string, string>()
  const note = (key: string, startedAt: string) => { if (startedAt > (latest.get(key) ?? '')) latest.set(key, startedAt) }
  for (const { run } of runs) {
    note(`${run.requirementId}/${run.workflowId}`, run.startedAt)
    if (primary.has(run.runId)) note(run.requirementId, run.startedAt)
  }
  const newer = (run: RunState, key: string) => (latest.get(key) ?? '') > run.startedAt
  return new Set(runs.filter(({ run }) => newer(run, `${run.requirementId}/${run.workflowId}`) || newer(run, run.requirementId)).map(({ run }) => run.runId))
}

export function computeRiskSnapshot(snapshot: RiskSnapshot, spaceId: string, now: Date, thresholds: RiskThresholds = {}): ComputedRisk[] {
  const at = now.toISOString(), time = now.getTime(), risks: ComputedRisk[] = []
  const add = (kind: Risk['kind'], level: Risk['level'], req: string, subject: string, title: string, detail: string, runId?: string, nodeId?: string, link?: string) => {
    const href = link ?? (runId ? stewardLinks.run(spaceId, runId, nodeId) : req ? stewardLinks.requirement(spaceId, req) : stewardLinks.overview(spaceId))
    risks.push({ key: `${kind}:${spaceId}/${req}/${subject}`, kind, level, spaceId, ...(req ? { requirementId: req } : {}), runId, nodeId,
      title, detail, evidence: [{ label: title, href }], firstSeenAt: at, lastSeenAt: at, actions: [{ label: '让管家协助处理', ask: `帮我处理${title}`, href }] })
  }
  if (snapshot.quality && !snapshot.quality.ok && (snapshot.quality.brokenAt !== undefined || !snapshot.quality.anchorBehind)) {
    const detail = `质量日志${snapshot.quality.brokenAt === undefined ? '' : `从第 ${snapshot.quality.brokenAt} 条起`}断链，缺陷、归因和评测结论可能不可信，请人工检查`
    add('gate-failed', 'high', '', 'quality-broken', '质量日志校验未通过', detail, undefined, undefined, `${stewardLinks.overview(spaceId)}/settings?tab=quality`)
  }
  for (const item of snapshot.attention) {
    const age = time - Date.parse(item.createdAt)
    if (!item.answeredAt && age > (thresholds.waitingMediumMs ?? 4 * 3600000)) add('waiting-human', age > (thresholds.waitingHighMs ?? 24 * 3600000) ? 'high' : 'medium', item.requirementId, item.requestId, '待办等待过久', item.ask, item.runId, item.nodeId)
  }
  const superseded = supersededRuns(snapshot)
  for (const { run, events, lastAt, interrupted } of snapshot.runs) {
    if (superseded.has(run.runId) && (interrupted || !['running', 'waiting_human'].includes(run.status))) continue
    const live = !interrupted && ['running', 'waiting_human'].includes(run.status)
    if (live) {
      const used = { tokens: 0, costUsd: 0, minutes: Math.max(0, (time - Date.parse(run.startedAt)) / 60000) }
      for (const event of events) if (event.type === 'harness.usage') {
        const usage = event.data as EventPayloads['harness.usage']; used.tokens += usage.inputTokens + usage.outputTokens; used.costUsd += usage.costUsd ?? 0
      }
      const ratio = budgetUsage(run.budget, used).ratio
      if (ratio >= (thresholds.budgetMedium ?? .8)) add('budget', ratio >= (thresholds.budgetHigh ?? 1) ? 'high' : 'medium', run.requirementId, run.runId, '运行预算预警', `用量达到 ${(ratio * 100).toFixed(1)}%`, run.runId)
    }
    // 不展开成参数：长运行的事件能有几十万条，Math.max(...events) 会爆栈
    let last = Date.parse(run.startedAt)
    for (const event of events) last = Math.max(last, Date.parse(event.ts))
    if (lastAt) last = Math.max(last, Date.parse(lastAt))
    if (interrupted) add('stalled', 'medium', run.requirementId, run.runId, '运行中断了', '执行它的进程已经退出，到运行页继续或终止', run.runId)
    else if (run.status === 'running' && time - last > (thresholds.stalledMs ?? 15 * 60000)) add('stalled', 'high', run.requirementId, run.runId, '运行长时间无新事件', '请检查运行中的节点', run.runId)
    const relevant = new Map<string, EventEnvelope>()
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      const key = `${event.type}:${event.nodeId ?? ''}`
      if (['retry.suppressed', 'review.exhausted', 'gate.result'].includes(event.type)) relevant.set(key, event)
    }
    for (const event of relevant.values()) {
      if (run.status === 'cancelled' || run.status === 'succeeded' || event.nodeId && run.nodes[event.nodeId]?.status === 'succeeded') continue
      if (event.type === 'retry.suppressed') add('repeat-failure', 'high', run.requirementId, `${run.runId}/${event.nodeId ?? ''}`, '重复失败已停止重试', (event.data as EventPayloads['retry.suppressed']).reason, run.runId, event.nodeId)
      if (event.type === 'review.exhausted') add('review-stuck', 'medium', run.requirementId, `${run.runId}/${event.nodeId ?? ''}`, '评审未能继续推进', (event.data as EventPayloads['review.exhausted']).reason ?? '评审轮次已用完', run.runId, event.nodeId)
      if (event.type === 'gate.result' && !(event.data as EventPayloads['gate.result']).pass) add('gate-failed', 'high', run.requirementId, `${run.runId}/${event.nodeId ?? ''}`, '交付校验未通过', '请检查失败的门禁项', run.runId, event.nodeId)
    }
  }
  for (const req of snapshot.requirements) {
    if (!req.dueAt || ['delivered', 'archived'].includes(req.status)) continue
    const duration = Date.parse(req.dueAt) - Date.parse(req.createdAt), remaining = Date.parse(req.dueAt) - time
    if (remaining < duration * (thresholds.deadlineRatio ?? .25)) add('deadline', 'medium', req.id, req.id, '需求临近截止时间', `截止时间 ${req.dueAt}`)
  }
  for (const defect of snapshot.defects ?? []) add('defect-escape', 'medium', defect.requirementId, defect.id, '已确认逃逸缺陷', defect.title)
  for (const card of snapshot.scorecards ?? []) if (card.regression?.suspected) {
    const subject = `${card.key.workflowId ?? ''}/${card.key.nodeId ?? card.label}`
    // 证据直接打开评测页这张成绩单（?card= 与评测页的 cardKey 同口径），不再落到空间总览。
    const link = `${stewardLinks.overview(spaceId)}/eval?card=${encodeURIComponent(card.key.workflowId ? subject : card.key.nodeId ?? card.label)}`
    add('regression', 'medium', '', subject, '成绩单疑似退化', `${card.label}：${card.regression.reason ?? '指标变差'}`, undefined, undefined, link)
  }
  return risks
}
export async function computeRisks(stores: ProjectStores, spaceId: string, now: Date, thresholds?: RiskThresholds): Promise<ComputedRisk[]> {
  const requirements = await stores.workspaces.listRequirements(), runs = await stores.runs.list()
  const quality = await qualityStatus(stores)
  // 风险只看用量、重复失败、评审卡住、门禁结果和最后一条事件的时间：按类型取缓存的子集，不再每次整份解析事件日志
  return computeRiskSnapshot({ requirements, runs: await Promise.all(runs.map(async (run) => {
    const [events, lastAt, liveness] = await Promise.all([runEventsOf(stores, run, RISK_EVENT_TYPES), runLastEventAt(stores, run), runLiveness(stores, run.runId, run)])
    return { run, events, lastAt, interrupted: liveness === 'interrupted' }
  })),
    attention: await stores.attention.list({ pending: true }),
    // 断链时这些读模型会拒绝读取；仍需返回校验风险和其他可独立计算的风险。
    defects: quality.ok ? (await Promise.all(requirements.map((req) => listDefects(stores, req.id)))).flat().filter((d) => d.status === 'confirmed') : [],
    scorecards: quality.ok ? await scorecards(stores, { by: 'node' }) : [],
    quality,
  }, spaceId, now, thresholds)
}
