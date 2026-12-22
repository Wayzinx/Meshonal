import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  RsiEvolutionRecord,
  RsiFinding,
  RsiQuickActionKind,
  RsiSnapshot,
  RsiTargetCategory,
} from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, RunState } from '../types.js'
import { listHarnessHealth, resetHarnessCircuit } from '../engine/harness-circuit.js'
import { runLiveness } from '../engine/lease.js'
import { buildExecutionTrace } from '../insights/execution-trace.js'
import { loadRunGraph } from '../store/run-graph.js'
import { createLessonStore, learnFromRun } from '../lessons/index.js'
import { scorecards } from '../eval/scorecards.js'
import { listGoalDrives, switchGoalDrive } from '../goals/index.js'
import { listSkillEvidence } from '../eval/skill-ablation.js'
import { writeFileAtomic } from '../store/fs-utils.js'
import { systemWrite } from '../engine/guard.js'

const MAX_RUNS_ANALYZED = 40
const rsiDir = (meshonalDir: string) => join(meshonalDir, 'rsi')
const historyFile = (meshonalDir: string) => join(rsiDir(meshonalDir), 'history.jsonl')

async function countEntries(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir)
    return entries.filter((name) => !name.startsWith('.') && name !== 'lessons').length
  } catch {
    return 0
  }
}

export async function listRsiHistory(meshonalDir: string): Promise<RsiEvolutionRecord[]> {
  try {
    const raw = await readFile(historyFile(meshonalDir), 'utf8')
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line) as RsiEvolutionRecord } catch { return undefined }
      })
      .filter((item): item is RsiEvolutionRecord => Boolean(item?.id))
      .reverse()
      .slice(0, 50)
  } catch {
    return []
  }
}

async function appendRsiHistory(meshonalDir: string, record: RsiEvolutionRecord): Promise<void> {
  await mkdir(rsiDir(meshonalDir), { recursive: true })
  await appendFile(historyFile(meshonalDir), `${JSON.stringify(record)}\n`, 'utf8')
}

/**
 * 跨运行 RSI（Recursive Self-Improvement）卡点挖掘器：
 * 零 token 聚合最近运行的结构化 Trace、Harness 健康、成绩单退化、经验库、技能库、知识库与待办历史，
 * 将真实卡点归因到 6 个可进化维度（框架、路由、流程、Skill、知识库、守卫经验）。
 */
export async function analyzeSpaceRsi(stores: ProjectStores, now = Date.now()): Promise<RsiSnapshot> {
  const lessonStore = stores.lessons ?? createLessonStore({ dir: join(stores.paths.knowledge, 'lessons'), root: stores.projectDir })
  const [allRuns, attention, harnessHealth, lessons, skillCount, knowledgeDocCount, history, nodeScorecards, requirements, drives] = await Promise.all([
    stores.runs.list(),
    stores.attention.list(),
    listHarnessHealth(stores.meshonalDir, now),
    lessonStore.list(),
    countEntries(stores.paths.skills),
    countEntries(stores.paths.knowledge),
    listRsiHistory(stores.meshonalDir),
    scorecards(stores, { by: 'node' }).catch(() => []),
    stores.workspaces.listRequirements(),
    listGoalDrives(stores),
  ])

  const recentRuns = [...allRuns]
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    .slice(0, MAX_RUNS_ANALYZED)

  let failedRuns = 0
  let interruptedRuns = 0
  let totalActiveMs = 0
  let totalWaitMs = 0
  let fallbackTotal = 0
  let hollowRuns = 0
  let repeatedFailures = 0
  let guardViolations = 0
  let reviewChurnCount = 0
  let outputRepairs = 0

  const fallbackRuns = new Set<string>()
  const hollowRunIds: string[] = []
  const hollowNodes = new Set<string>()
  const repeatedRunIds: string[] = []
  const repeatedNodes = new Set<string>()
  const guardRunIds: string[] = []
  const guardNodes = new Set<string>()
  const reviewChurnRuns: string[] = []
  const reviewChurnNodes = new Set<string>()
  const interruptedRunIds: string[] = []
  const failedRunIds: string[] = []
  const outputRepairRuns: string[] = []
  const outputRepairNodes = new Set<string>()
  const fallbackByHarness = new Map<string, number>()

  for (const run of recentRuns) {
    if (run.status === 'failed') { failedRuns++; failedRunIds.push(run.runId) }
    if (run.status === 'running' && await runLiveness(stores, run.runId, run) === 'interrupted') {
      interruptedRuns++
      interruptedRunIds.push(run.runId)
    }
    const snapshot = await stores.runs.getWorkflow(run.runId)
    if (!snapshot) continue
    const [events, records] = await Promise.all([
      stores.events.read(run.runId),
      loadRunGraph(stores, run.runId),
    ])
    const trace = buildExecutionTrace(run, events, snapshot, records, now)
    totalActiveMs += trace.activeMs
    totalWaitMs += trace.waitMs
    fallbackTotal += trace.fallbackCount
    if (trace.fallbackCount > 0) fallbackRuns.add(run.runId)

    let runHollow = false
    for (const b of trace.bottlenecks) {
      if (b.kind === 'hollow_execution') { runHollow = true; hollowNodes.add(b.nodeId) }
      if (b.kind === 'repeated_failure') { repeatedFailures++; repeatedRunIds.push(run.runId); repeatedNodes.add(b.nodeId) }
      if (b.kind === 'guard_violation') { guardViolations += b.count ?? 1; guardRunIds.push(run.runId); guardNodes.add(b.nodeId) }
      if (b.kind === 'review_churn') { reviewChurnCount++; reviewChurnRuns.push(run.runId); reviewChurnNodes.add(b.nodeId) }
      if (b.kind === 'output_repair') { outputRepairs += b.count ?? 1; outputRepairRuns.push(run.runId); outputRepairNodes.add(b.nodeId) }
    }
    if (runHollow) { hollowRuns++; hollowRunIds.push(run.runId) }

    for (const n of trace.nodes) {
      for (const att of n.attempts) {
        for (const inv of att.invocations) {
          if (inv.outcome === 'error' && inv.fallbackIndex === 0) {
            fallbackByHarness.set(inv.harness, (fallbackByHarness.get(inv.harness) ?? 0) + 1)
          }
        }
      }
    }
  }

  const runsAnalyzed = recentRuns.length
  const avgActiveMs = runsAnalyzed ? Math.round(totalActiveMs / runsAnalyzed) : 0
  const avgWaitMs = runsAnalyzed ? Math.round(totalWaitMs / runsAnalyzed) : 0
  const waitRatio = totalActiveMs + totalWaitMs > 0 ? totalWaitMs / (totalActiveMs + totalWaitMs) : 0
  const humanInterventions = attention.length
  const answeredCount = attention.filter((a) => a.answeredAt && a.answer?.trim()).length
  const regressed = nodeScorecards.filter((c) => c.regression?.suspected)
  const lessonsActive = lessons.filter((l) => l.status === 'active').length
  const lessonsTentative = lessons.filter((l) => l.status === 'tentative').length
  const lessonsRetired = lessons.filter((l) => l.status === 'retired').length

  const findings: RsiFinding[] = []
  const push = (finding: Omit<RsiFinding, 'id'>) => {
    findings.push({ ...finding, id: `rsi-${finding.category}-${findings.length + 1}` })
  }

  // 1. Harness 路由优化
  const trippedHarnesses = harnessHealth.filter((h) => h.state === 'open')
  if (trippedHarnesses.length > 0 || fallbackTotal >= 3) {
    const worstHarness = [...fallbackByHarness.entries()].sort((a, b) => b[1] - a[1])[0]
    push({
      category: 'routing',
      severity: trippedHarnesses.length > 0 || fallbackTotal >= 10 ? 'critical' : 'warn',
      title: trippedHarnesses.length
        ? `${trippedHarnesses.length} 个 Harness 处于熔断状态，累计触发 ${fallbackTotal} 次故障切换`
        : `主 Harness 频繁失效：最近 ${runsAnalyzed} 次运行共发生 ${fallbackTotal} 次切换`,
      evidence: worstHarness
        ? `首选 ${worstHarness[0]} 失败 ${worstHarness[1]} 次${trippedHarnesses.length ? `；当前熔断：${trippedHarnesses.map((h) => `${h.harness}（${h.lastKind ?? '故障'}）`).join('、')}` : ''}`
        : `在 ${fallbackRuns.size} 次运行中发生 ${fallbackTotal} 次切换`,
      metric: `${fallbackTotal} 次切换`,
      affectedRuns: [...fallbackRuns].slice(0, 6),
      affectedNodes: [],
      recommendation: '将持续认证失败或 502 高发的 Harness 降级为备用（fallback），并把稳定可用的 Harness 设为角色默认首选。',
      stewardPrompt: `分析当前空间最近的 Harness 切换与失败记录（共 ${fallbackTotal} 次切换），给出把不稳定首选 Harness 调整为备用、启用稳定默认路由的最小配置提案。`,
      ...(trippedHarnesses.length > 0 ? { action: { kind: 'reset_harness_circuits', label: '重置熔断状态' } } : {}),
    })
  }

  // 2. 流程空转与卡点治理
  if (hollowRuns > 0) {
    push({
      category: 'workflow',
      severity: 'critical',
      title: `检测到 ${hollowRuns} 次疑似「空转成功」运行（标记完成但实际未执行或范围未封口）`,
      evidence: `节点 ${[...hollowNodes].join('、')} 在摘要/结果中报告未执行或范围未封口却返回 succeeded，导致下游继续消耗大量 Token。`,
      metric: `${hollowRuns} 次空转`,
      affectedRuns: hollowRunIds.slice(0, 6),
      affectedNodes: [...hollowNodes],
      recommendation: '在 scope / prepare 之后增加确定性前置门禁（preflight-gate）与非零执行完成标准，缺仓库/环境/封口时立即阻塞并聚合成单条清晰待办，禁止空跑后续节点。',
      stewardPrompt: `针对空转运行 ${hollowRunIds.slice(0, 3).join('、')}（节点 ${[...hollowNodes].join('、')}），帮我用 workflow 提案补充前置预检门禁和完成标准，杜绝 0 执行却标记交付。`,
    })
  }

  if (repeatedFailures > 0 || reviewChurnCount >= 2) {
    push({
      category: 'workflow',
      severity: repeatedFailures > 0 ? 'critical' : 'warn',
      title: repeatedFailures > 0
        ? `发生 ${repeatedFailures} 次重复失败熔断（同一错误空转 2 次以上）`
        : `评审高频往返（${reviewChurnCount} 次多轮打回或耗尽）`,
      evidence: `高发节点：${[...new Set([...repeatedNodes, ...reviewChurnNodes])].slice(0, 6).join('、')}`,
      metric: repeatedFailures > 0 ? `${repeatedFailures} 次熔断` : `${reviewChurnCount} 次往返`,
      affectedRuns: [...new Set([...repeatedRunIds, ...reviewChurnRuns])].slice(0, 6),
      affectedNodes: [...new Set([...repeatedNodes, ...reviewChurnNodes])],
      recommendation: '收紧节点输入/输出契约（例如将人工决策写入 decisions/、评审报告路径对齐），并把高频评审打回项沉淀进角色提示词与预防性经验库。',
      stewardPrompt: `排查节点 ${[...new Set([...repeatedNodes, ...reviewChurnNodes])].join('、')} 的重复失败与评审往返根因，生成 workflow 契约或角色提示词优化提案。`,
      action: { kind: 'harvest_lessons', label: '立即从卡点提炼经验' },
    })
  }

  // 3. Skill 优化
  if (skillCount === 0 || outputRepairs >= 2 || regressed.length > 0) {
    push({
      category: 'skill',
      severity: regressed.length > 0 ? 'critical' : 'warn',
      title: skillCount === 0
        ? '空间本地技能库（skills/）为空，Agent 每次运行需重复拉取并塞满上下文'
        : regressed.length > 0
          ? `${regressed.length} 个节点成绩单出现退化，需优化对应 Skill / Prompt`
          : `发生 ${outputRepairs} 次结构化输出修正追问`,
      evidence: skillCount === 0
        ? '当前空间 skills/ 下未安装本地技能包，导致准备阶段重复读取外部技能原文并放大 Token 成本。'
        : regressed.length > 0
          ? regressed.slice(0, 3).map((c) => `${c.label}：${c.regression?.reason}`).join('；')
          : `节点 ${[...outputRepairNodes].join('、')} 多次触发 output.invalid 追问修复。`,
      metric: skillCount === 0 ? '0 本地 Skill' : regressed.length > 0 ? `${regressed.length} 项退化` : `${outputRepairs} 次修正`,
      affectedRuns: outputRepairRuns.slice(0, 6),
      affectedNodes: [...outputRepairNodes, ...regressed.map((r) => r.key.nodeId ?? r.label)],
      recommendation: skillCount === 0
        ? '将常用工作流技能持久化安装到空间 skills/ 目录并绑定到对应角色，减少重复拉取与上下文膨胀。'
        : '根据退化成绩单与输出校验错误，提炼清晰输出模板与反例写入 Skill/角色指令，并跑沙箱回放验证。',
      stewardPrompt: '结合当前空间的成绩单、输出校验修正与技能目录现状，给出 Skill 补齐或增量优化提案，并建议需要回放验证的样本。',
    })
  }

  // 4. 知识库进化
  if (knowledgeDocCount === 0 || (answeredCount >= 2 && knowledgeDocCount <= 1)) {
    push({
      category: 'knowledge',
      severity: knowledgeDocCount === 0 ? 'warn' : 'info',
      title: knowledgeDocCount === 0
        ? `知识库为空，但历史已积累 ${answeredCount} 条人工决策答复尚未沉淀`
        : `可把 ${answeredCount} 条已确认人工答复沉淀为知识库，减少同类提问卡点`,
      evidence: `当前 knowledge/ 下共有 ${knowledgeDocCount} 份文档，历史待办中有 ${answeredCount} 条真实人工答复（包含环境、范围、约定等可复用事实）。`,
      metric: `${knowledgeDocCount} 知识文档`,
      affectedRuns: [...new Set(attention.filter((a) => a.answeredAt).map((a) => a.runId))].slice(0, 6),
      affectedNodes: [...new Set(attention.filter((a) => a.answeredAt).map((a) => a.nodeId))].slice(0, 6),
      recommendation: '一键将历史已确认的人工决策与卡点经验沉淀到 knowledge/rsi-decisions.md，并在后续节点中自动检索复用，避免反复问人同样的问题。',
      stewardPrompt: '总结本空间历史上所有已回答的人工待办与常见未知项，提议沉淀为结构化知识库文档并绑定给相关角色。',
      action: { kind: 'seed_kb_from_decisions', label: '一键沉淀决策到知识库' },
    })
  }

  // 5. 守卫与经验自学习
  if (guardViolations > 0 || (lessonsActive === 0 && (failedRuns > 0 || repeatedFailures > 0))) {
    push({
      category: 'guardrail',
      severity: guardViolations > 0 ? 'warn' : 'info',
      title: guardViolations > 0
        ? `发生 ${guardViolations} 次写权限/输出契约守卫拦截`
        : `经验自学习尚未沉淀启用规则（当前启用 ${lessonsActive} 条，试用 ${lessonsTentative} 条）`,
      evidence: guardViolations > 0
        ? `节点 ${[...guardNodes].join('、')} 多次触发 guard.violation，需对齐角色 writeScope 或自动提炼边界提醒经验。`
        : `已分析 ${runsAnalyzed} 次运行（含 ${failedRuns} 次失败），可立即执行全量经验提炼生成预防性规则。`,
      metric: guardViolations > 0 ? `${guardViolations} 次拦截` : `${lessonsActive} 启用 / ${lessonsTentative} 试用`,
      affectedRuns: guardRunIds.slice(0, 6),
      affectedNodes: [...guardNodes],
      recommendation: '运行一键卡点经验提炼（支持首轮预防性召回与 15% 对照组自动晋升），并检查高频越界角色的 writeScope 配置。',
      stewardPrompt: '检查本空间触发 guard.violation 的角色与节点，评估是否需要收窄工具输出目录或调整最小 writeScope。',
      action: { kind: 'harvest_lessons', label: '提炼预防性经验' },
    })
  }

  // 6. 框架持续推进与遗留中断
  const activeReqs = requirements.filter((r) => r.status === 'active')
  // 人停过的是有意关掉的，不再劝
  const undrivenActive = activeReqs.filter((r) => !drives.some((d) => d.requirementId === r.id && (d.enabled || d.pausedBy)))
  const staleDeliveredPending = attention.filter((a) => !a.answeredAt && requirements.some((r) => r.id === a.requirementId && r.status === 'delivered'))
  if (interruptedRuns > 0 || undrivenActive.length > 0 || waitRatio > 0.7 || staleDeliveredPending.length > 0) {
    const parts: string[] = []
    if (interruptedRuns > 0) parts.push(`${interruptedRuns} 个中断运行待续跑`)
    if (undrivenActive.length > 0) parts.push(`${undrivenActive.length} 个活跃需求未开启持续推进`)
    if (waitRatio > 0.7) parts.push(`人工等待占比高达 ${Math.round(waitRatio * 100)}%`)
    if (staleDeliveredPending.length > 0) parts.push(`${staleDeliveredPending.length} 条已交付需求残留未关闭待办`)
    push({
      category: 'framework',
      severity: interruptedRuns > 0 || staleDeliveredPending.length > 0 ? 'warn' : 'info',
      title: `持续推进可优化：${parts.join('、')}`,
      evidence: `活跃需求 ${activeReqs.length} 个，已开启持续推进 ${drives.filter((d) => d.enabled && activeReqs.some((r) => r.id === d.requirementId)).length} 个；平均有效执行 ${Math.round(avgActiveMs / 60_000)}m vs 平均等待 ${Math.round(avgWaitMs / 60_000)}m。`,
      metric: waitRatio > 0 ? `等待占比 ${Math.round(waitRatio * 100)}%` : `${interruptedRuns} 中断`,
      affectedRuns: interruptedRunIds.slice(0, 6),
      affectedNodes: [],
      recommendation: '为活跃需求开启持续推进：待办答完、运行结束或中断后，Lead 自己接着做，没有新进展不花 Token。不阻断的澄清问题配好时限和默认答案。',
      stewardPrompt: '帮我检查当前空间所有处于等待或中断状态的需求，说明哪些适合开启持续推进，哪些旧待办可以收敛关闭。',
      ...(undrivenActive.length > 0 ? { action: { kind: 'enable_goal_drive', label: `为 ${undrivenActive.length} 个活跃需求开启持续推进` } } : {}),
    })
  }

  // 计算 0–100 综合流程健康分
  let score = 100
  score -= Math.min(25, hollowRuns * 12)
  score -= Math.min(20, repeatedFailures * 8)
  score -= Math.min(18, Math.round(fallbackTotal * 1.5))
  score -= Math.min(15, guardViolations * 5)
  score -= Math.min(12, regressed.length * 6)
  score -= Math.min(10, interruptedRuns * 5)
  if (skillCount === 0) score -= 5
  if (knowledgeDocCount === 0) score -= 5
  const healthScore = Math.max(15, Math.min(100, score))

  // Skill 纯模型基线消融检查（docs/design/39 §3.3）：跑输纯模型或增耗无增益时提出精简/退役建议
  const skillEvidences = await listSkillEvidence(stores.paths.skills)
  const bloatSkills = skillEvidences.filter(
    (s) => s.status === 'hurts' || (s.status === 'no_diff' && (s.costDeltaRatio ?? 0) >= 0.25),
  )
  for (const s of bloatSkills) {
    findings.push({
      id: `bloat-skill-${s.skill}`,
      category: 'skill',
      severity: s.status === 'hurts' ? 'critical' : 'warn',
      title: `Skill「${s.skill}」消融跑输纯模型基线`,
      evidence: s.note ?? `状态 ${s.status}，ΔPass=${s.passDelta ?? 0}`,
      metric: s.passDelta !== undefined ? `Δ ${(s.passDelta * 100).toFixed(1)}pp` : s.status,
      affectedRuns: s.evalRunId ? [s.evalRunId] : [],
      affectedNodes: [],
      recommendation: `建议精简或停用 skills/${s.skill}，避免无效提示词拖低效果或浪费预算。`,
      stewardPrompt: `查看 skills/${s.skill} 的消融结果并生成精简或退役提案。`,
      action: { kind: 'retire_bloat_skill', label: `标记 ${s.skill} 待退役`, params: { skill: s.skill } },
    })
  }

  const sevRank = { critical: 3, warn: 2, info: 1 }
  findings.sort((a, b) => sevRank[b.severity] - sevRank[a.severity])

  return {
    generatedAt: new Date(now).toISOString(),
    runsAnalyzed,
    healthScore,
    metrics: {
      totalRuns: allRuns.length,
      failedRuns,
      interruptedRuns,
      avgActiveMs,
      avgWaitMs,
      waitRatio,
      fallbackTotal,
      hollowRuns,
      repeatedFailures,
      guardViolations,
      humanInterventions,
      skillCount,
      knowledgeDocCount,
      lessonsActive,
      lessonsTentative,
      lessonsRetired,
      regressedNodes: regressed.length,
    },
    harnessHealth,
    findings,
    history,
  }
}

/**
 * 执行低风险、可审计的软层 RSI 自我优化动作，并在 .meshonal/rsi/history.jsonl 留痕。
 * 硬层改动（workflow / skill / role / config）始终走 StewardProposal 差异预览与验证门禁。
 */
export async function runRsiAction(
  stores: ProjectStores,
  kind: RsiQuickActionKind,
  actor: Actor,
): Promise<{ record: RsiEvolutionRecord; snapshot: RsiSnapshot }> {
  const before = await analyzeSpaceRsi(stores)
  const at = new Date().toISOString()
  let category: RsiTargetCategory = 'framework'
  let title = ''
  let summary = ''
  let details: Record<string, unknown> = {}

  if (kind === 'harvest_lessons') {
    category = 'guardrail'
    title = '从历史运行卡点自动提炼预防性经验'
    const lessonStore = stores.lessons ?? createLessonStore({ dir: join(stores.paths.knowledge, 'lessons'), root: stores.projectDir })
    const enrichedStores = stores.lessons ? stores : { ...stores, lessons: lessonStore }
    const runs = (await stores.runs.list())
      .filter((r) => r.status !== 'running' && r.status !== 'waiting_human')
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, 20)
    const learned: string[] = []
    for (const r of runs) {
      try {
        const created = await learnFromRun({ stores: enrichedStores, runId: r.runId })
        for (const l of created) learned.push(`${l.id}: ${l.title}`)
      } catch {
        // 单个历史运行缺快照时跳过
      }
    }
    summary = learned.length
      ? `扫描 ${runs.length} 次历史运行，新提炼 ${learned.length} 条预防性经验进入试用对照组。`
      : `扫描 ${runs.length} 次历史运行，当前无新增重复卡点经验（已有规则均已收录）。`
    details = { scannedRuns: runs.length, learnedCount: learned.length, learned: learned.slice(0, 10) }
  } else if (kind === 'seed_kb_from_decisions') {
    category = 'knowledge'
    title = '沉淀已确认人工决策与历史经验至知识库'
    const [attention, lessons] = await Promise.all([
      stores.attention.list(),
      stores.lessons ? stores.lessons.list() : Promise.resolve([]),
    ])
    const answered = attention.filter((a) => a.answeredAt && (a.answer?.trim() || a.decision))
    const lines = [
      '# 空间决策与卡点经验沉淀（RSI 自动维护）',
      '',
      `> 更新时间：${at} · 来源：${answered.length} 条已确认人工待办 + ${lessons.filter((l) => l.status !== 'retired').length} 条活跃/试用经验`,
      '',
      '## 一、已确认人工决策与范围约定',
      '',
    ]
    if (!answered.length) {
      lines.push('（暂无已回答待办记录）', '')
    } else {
      for (const item of answered.slice(-30).reverse()) {
        lines.push(`### ${item.requirementId} · ${item.nodeId}（${item.answeredAt?.slice(0, 10) ?? ''}）`)
        lines.push(`- **提问**：${item.ask.replace(/\s+/g, ' ').slice(0, 240)}`)
        lines.push(`- **结论**：${[item.decision, item.answer].filter(Boolean).join(' — ')}`)
        lines.push('')
      }
    }
    const activeLessons = lessons.filter((l) => l.status !== 'retired')
    if (activeLessons.length) {
      lines.push('## 二、历史卡点与预防经验', '')
      for (const l of activeLessons.slice(0, 30)) {
        lines.push(`### ${l.title}（${l.status}）`)
        lines.push(l.body)
        lines.push('')
      }
    }
    const docPath = join(stores.paths.knowledge, 'rsi-decisions.md')
    await systemWrite(stores.projectDir, ['knowledge/rsi-decisions.md', 'knowledge/rsi-decisions.md.*.tmp'], async () => {
      await mkdir(stores.paths.knowledge, { recursive: true })
      await writeFileAtomic(docPath, `${lines.join('\n')}\n`)
    })
    summary = `已将 ${answered.length} 条人工决策与 ${activeLessons.length} 条经验写入 knowledge/rsi-decisions.md。`
    details = { path: 'knowledge/rsi-decisions.md', decisions: answered.length, lessons: activeLessons.length }
  } else if (kind === 'reset_harness_circuits') {
    category = 'routing'
    title = '重置所有已熔断的 Harness 冷却状态'
    await resetHarnessCircuit(stores.meshonalDir)
    summary = '已清空本空间所有 Harness 熔断缓存，下次调用将重新探测可用性。'
  } else if (kind === 'enable_goal_drive') {
    category = 'framework'
    title = '为活跃需求开启持续推进'
    const decided = new Set((await listGoalDrives(stores)).filter((d) => d.enabled || d.pausedBy).map((d) => d.requirementId))
    const enabledIds = (await stores.workspaces.listRequirements()).filter((r) => r.status === 'active' && !decided.has(r.id)).map((r) => r.id)
    for (const id of enabledIds) await switchGoalDrive(stores, id, { action: 'enable', note: '在「自我改进」里一起开启' }, actor)
    summary = enabledIds.length
      ? `已为 ${enabledIds.length} 个活跃需求开启持续推进：${enabledIds.join('、')}。`
      : '没有可以开启的：进行中的需求都开着，或者被人停过。'
    details = { enabledIds }
  } else if (kind === 'retire_bloat_skill') {
    category = 'skill'
    title = '核对并标记消融跑输纯模型的 Skill 待退役'
    const evidences = await listSkillEvidence(stores.paths.skills)
    const bloat = evidences.filter((s) => s.status === 'hurts' || (s.status === 'no_diff' && (s.costDeltaRatio ?? 0) >= 0.25))
    summary = bloat.length
      ? `已登记 ${bloat.length} 个低效/负增益 Skill（${bloat.map((s) => s.skill).join('、')}），请通过总管提案审批精简或移除，原文件保留未自动删除。`
      : '当前没有消融跑输纯模型的 Skill。'
    details = { bloatSkills: bloat.map((s) => s.skill) }
  }

  const record: RsiEvolutionRecord = {
    id: `evo-${randomUUID().slice(0, 8)}`,
    at,
    category,
    kind,
    title,
    status: 'applied',
    summary,
    appliedBy: actor,
    beforeScore: before.healthScore,
    details,
  }
  await appendRsiHistory(stores.meshonalDir, record)
  const snapshot = await analyzeSpaceRsi(stores)
  return { record, snapshot }
}
