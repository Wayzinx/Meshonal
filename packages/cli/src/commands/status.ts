import { latestRun, requirementState } from '../requirement-state.js'
import type { Requirement, RequirementOutcome, ProjectStores, RunState, StageProgress } from '@meshonal/core'
import { FLOW_LABEL, PHASE_LABEL, acceptanceLabel, basisLabel, basisWarning, createInsights, loadRunGraph, releaseLabel, requirementPhase, stageProgress } from '@meshonal/core'
import { createPrinter } from '../output.js'
import { openStores } from '../project.js'

const STATUS_ICON: Record<StageProgress['status'], string> = {
  done: '✔',
  running: '●',
  waiting_human: '◐',
  failed: '✘',
  todo: '○',
}

export async function runStatus(project: string | undefined, req: string | undefined, json: boolean): Promise<void> {
  const stores = await openStores(project)
  const printer = createPrinter(json)
  const requirements = await stores.workspaces.listRequirements()
  const matched = req === undefined ? requirements : requirements.filter((item) => item.id === req)
  if (req !== undefined && matched.length === 0) throw new Error(`需求不存在：${req}`)
  const attention = await stores.attention.list({ pending: true })
  const runs = await stores.runs.list(req === undefined ? undefined : { requirementId: req })
  const states = await Promise.all(matched.map((item) => requirementState(stores, item)))
  const selected = states.map((item) => item.requirement)
  const stages = await Promise.all(states.map(async ({ requirement, primaryRun }) => {
    const shown = primaryRun ?? latestRun(runs, requirement.id)
    return shown === undefined ? [] : await stageBar(stores, shown)
  }))
  if (json) {
    printer.data(selected.map((requirement, index) => ({
      requirement,
      stages: stages[index] ?? [],
      runs: runs.filter((run) => run.requirementId === requirement.id),
      attention: attention.filter((item) => item.requirementId === requirement.id),
    })))
    return
  }
  if (selected.length === 0) {
    printer.text(printer.colors.dim('还没有需求。用 meshonal req new "<title>" 创建。'))
    return
  }
  for (const [index, requirement] of selected.entries()) {
    const stageText = (stages[index] ?? []).map((stage) => {
      const color = stage.status === 'done' ? printer.colors.green
        : stage.status === 'failed' ? printer.colors.red
          : stage.status === 'running' || stage.status === 'waiting_human' ? printer.colors.yellow
            : printer.colors.dim
      return `${color(stage.title)} ${color(STATUS_ICON[stage.status])}`
    }).join(printer.colors.dim(' → '))
    const waiting = attention.filter((item) => item.requirementId === requirement.id)
    printer.text(`${printer.colors.cyan(requirement.id)}  ${requirement.title}  ${printer.colors.dim(PHASE_LABEL[requirementPhase({ ...requirement, pendingAttention: waiting.length })])}`)
    if (stageText !== '') printer.text(`  ${stageText}`)
    if (requirement.outcome.flow !== 'none') printer.text(`  ${outcomeLine(requirement.outcome)}`)
    const own = runs.filter((run) => run.requirementId === requirement.id)
    const latest = latestRun(own, requirement.id)
    if (latest) printer.text(`  最近运行：${latest.runId}  ${latest.status}  ${printer.colors.dim(latest.startedAt)}`)
    for (const item of waiting) {
      printer.text(`  ${printer.colors.yellow('待办')} ${printer.colors.cyan(item.requestId)} ${item.ask}`)
    }
  }
}

const outcomeLine = ({ flow, acceptance, release }: RequirementOutcome): string =>
  `流程 ${FLOW_LABEL[flow]} · 验收 ${acceptanceLabel(acceptance)} · 准出 ${releaseLabel(release)}${release?.basis ? `（${basisWarning(release) ?? basisLabel(release.basis)}）` : ''}`

async function stageBar(stores: ProjectStores, run: RunState): Promise<StageProgress[]> {
  const snapshot = await stores.runs.getWorkflow(run.runId)
  if (snapshot) return stageProgress(snapshot, run, await loadRunGraph(stores, run.runId))
  return []
}

export async function runTrace(project: string | undefined, req: string, json: boolean): Promise<void> {
  const stores = await openStores(project)
  const requirement: Requirement | undefined = await stores.workspaces.getRequirement(req)
  if (!requirement) throw new Error(`需求不存在：${req}`)
  const insights = createInsights(stores)
  const graph = await insights.traceGraph(req)
  const printer = createPrinter(json)
  const metrics = await insights.metrics(req)
  if (json) {
    printer.data({ ...graph, acCoverage: metrics.acCoverage ?? [] })
    return
  }
  printer.text(printer.colors.bold(`追溯：${req} ${requirement.title}`))
  if (metrics.acCoverage !== undefined) {
    printer.text('AC 覆盖：')
    for (const item of metrics.acCoverage) {
      const icon = item.status === 'covered' ? printer.colors.green('✔') : item.status === 'partial' ? printer.colors.yellow('◐') : printer.colors.red('✘')
      printer.text(`  ${icon} ${item.ac}  ${item.title}  用例 ${item.cases} 通过 ${item.passed} 失败 ${item.failed}`)
    }
  }
  printer.text('追溯边：')
  for (const edge of graph.edges) {
    const label = edge.rel === 'covers' ? '覆盖' : edge.rel === 'verifies' ? '验证' : edge.rel === 'derives' ? '派生' : edge.rel === 'produced' ? '产出' : edge.rel === 'judged' ? '判决' : '实现'
    printer.text(`  ${printer.colors.cyan(edge.from)} -${label}→ ${edge.to}`)
  }
}
