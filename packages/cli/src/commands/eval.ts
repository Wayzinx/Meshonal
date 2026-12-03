import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectCommands } from '@meshonal/server'
import { executeCommand } from '../execute-command.js'
import type { EvalRun } from '@meshonal/core'
import {
  compareSuiteRuns,
  evaluateJudgeCalibration,
  formatSuiteReport,
  getEvalRun,
  loadSuiteCasesJsonl,
  loadSuiteRun,
  parseEvalTarget,
  runNodeSandboxEval,
  runSkillEval,
  scorecards,
  waitEvalRun,
  type EvalVariant,
  type HarnessSelector,
  type JudgeCalibrationSample,
  type NodeSandboxCase,
  type ScorecardOptions,
} from '@meshonal/core'
import { createPrinter } from '../output.js'
import { engineDependencies, loadRuntime, openStores } from '../project.js'
import { expectPositionals, parsePositiveInt, UsageError, type ParsedCli } from '../args.js'

export interface EvalCli extends Omit<ParsedCli, 'options'> {
  options: ParsedCli['options'] & { by?: string; workflow?: string; target?: string; defects?: boolean; variant?: string[]; judge?: string; title?: string; desc?: string; severity?: string; note?: string; role?: string }
}
export type EvalCliRegister = (command: string, handler: (cli: EvalCli) => Promise<number>) => void
export function registerEvalCommands(register: EvalCliRegister): void { register('eval', runEvalCommand) }
export async function runEvalCommand(cli: EvalCli): Promise<number> {
  const [sub, ...args] = cli.positionals, options = cli.options
  const printer = createPrinter(options.json)
  const output = (value: unknown) => options.json ? printer.data(value) : printer.text(JSON.stringify(value, null, 2))
  if (sub === 'scorecards') {
    expectPositionals('eval scorecards', args, 0, 0)
    output(await scorecards(await openStores(options.project), { by: (options.by ?? 'node') as ScorecardOptions['by'], workflowId: options.workflow }))
  } else if (sub === 'collect') {
    expectPositionals('eval collect', args, 0, 0)
    const stores = await openStores(options.project)
    output(await executeCommand(stores, projectCommands(stores), 'eval.collect', { target: options.target ? parseEvalTarget(options.target) : undefined, includeDefects: options.defects }, options.reason))
  } else if (sub === 'sample' || sub === 'retire') {
    expectPositionals(`eval ${sub}`, args, sub === 'sample' ? 0 : 1)
    const stores = await openStores(options.project)
    output(await executeCommand(stores, projectCommands(stores), sub === 'sample' ? 'eval.sample' : 'eval.retire', sub === 'sample' ? JSON.parse(options.input ?? '{}') : { caseId: args[0] }, options.reason))
  } else if (sub === 'show') {
    expectPositionals('eval show', args, 1, 1)
    output(await getEvalRun(await openStores(options.project), args[0]!))
  } else if (sub === 'run') {
    expectPositionals('eval run', args, 1, 1)
    const context = await loadRuntime(options.project, { mock: options.mock })
    const variants = (options.variant ?? []).map((value) => JSON.parse(value) as EvalVariant)
    const judge = options.judge ? options.judge.trim().startsWith('{') ? JSON.parse(options.judge) as HarnessSelector : { ...context.profiles.evaluator?.harness, harness: context.profiles.evaluator?.harness.harness ?? 'native', model: options.judge } : undefined
    const run = await executeCommand<EvalRun>(context.stores, projectCommands(context.stores, {}, engineDependencies(context)), 'eval.run', { target: parseEvalTarget(args[0]!), variants, judge, repeats: options.repeats ? parsePositiveInt(options.repeats, '--repeats') : undefined }, options.reason)
    // CLI 进程拥有后台任务，退出前等落盘，避免留下永远 running 的记录。
    const finished = await waitEvalRun(context.stores, run.id)
    output(finished)
    return finished.status === 'done' ? 0 : 1
  } else if (sub === 'skill') {
    expectPositionals('eval skill', args, 1, 1)
    const context = await loadRuntime(options.project, { mock: options.mock, skipWorkflows: true })
    const repeats = options.repeats ? parsePositiveInt(options.repeats, '--repeats') : 1
    const report = await runSkillEval(engineDependencies(context), {
      skillName: args[0]!,
      role: options.role,
      repeats,
      allowLocalTemp: true,
      outDir: join(context.stores.meshonalDir, 'evals', 'suites'),
    })
    if (options.json) printer.data(report)
    else {
      if (report.trigger) {
        printer.text(`Skill 触发评测 (${report.skillName})：accuracy=${(report.trigger.accuracy * 100).toFixed(1)}% · F1=${(report.trigger.f1 * 100).toFixed(1)}% · 误触发率=${(report.trigger.falseTriggerRate * 100).toFixed(1)}%`)
      }
      if (report.candidateRun) printer.text(formatSuiteReport(report.candidateRun, report.comparison))
    }
    return report.verdict === 'worse' ? 1 : 0
  } else if (sub === 'replay-node') {
    expectPositionals('eval replay-node', args, 2, 2)
    const context = await loadRuntime(options.project, { mock: options.mock, skipWorkflows: true })
    const cases = (await loadSuiteCasesJsonl(args[1]!)) as NodeSandboxCase[]
    const variants = (options.variant ?? []).map((value) => JSON.parse(value) as EvalVariant)
    const candidate = variants[0] ?? { id: 'candidate', label: '候选配方' }
    const repeats = options.repeats ? parsePositiveInt(options.repeats, '--repeats') : 1
    const report = await runNodeSandboxEval(engineDependencies(context), {
      targetId: args[0]!,
      role: options.role ?? 'dev',
      cases,
      candidate,
      repeats,
      allowLocalTemp: true,
      outDir: join(context.stores.meshonalDir, 'evals', 'suites', `node-${args[0]!.replace(/[^a-zA-Z0-9_-]/g, '_')}`),
    })
    if (options.json) printer.data(report)
    else printer.text(formatSuiteReport(report.candidateRun, report.comparison))
    return report.comparison.verdict === 'worse' ? 1 : 0
  } else if (sub === 'compare') {
    expectPositionals('eval compare', args, 2, 2)
    const [baseline, candidate] = await Promise.all([loadSuiteRun(args[0]!), loadSuiteRun(args[1]!)])
    const comparison = compareSuiteRuns(baseline, candidate)
    if (options.json) printer.data(comparison)
    else printer.text(formatSuiteReport(candidate, comparison))
    return comparison.verdict === 'worse' ? 1 : 0
  } else if (sub === 'calibrate') {
    expectPositionals('eval calibrate', args, 1, 1)
    const raw = await readFile(args[0]!, 'utf8')
    const trimmed = raw.trim()
    const samples: JudgeCalibrationSample[] = trimmed.startsWith('[')
      ? JSON.parse(trimmed) as JudgeCalibrationSample[]
      : trimmed.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line) as JudgeCalibrationSample)
    const report = evaluateJudgeCalibration(samples)
    output(report)
    return report.ready ? 0 : 1
  } else throw new UsageError('eval 子命令：scorecards | collect | run | show | sample | retire | skill | replay-node | compare | calibrate')
  return 0
}
