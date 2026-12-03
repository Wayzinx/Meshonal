import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  agent,
  compareSuiteRuns,
  defineWorkflow,
  formatSuiteReport,
  gate,
  loadSuiteCasesJsonl,
  loadSuiteRun,
  runWorkflowBenchmark,
  script,
  type AgentProfile,
  type HarnessAdapter,
  type WorkflowBenchCase,
} from '@meshonal/core'

const execFileAsync = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const casesFile = join(here, 'cases.jsonl')

/** 迷你交付流水线（spec → dev → test → delivery-gate），供离线与真实模型端到端基准复用。 */
const miniDeliveryWorkflow = defineWorkflow({
  id: 'mini-delivery',
  title: '迷你端到端交付基准线',
  version: '1',
  stages: [
    { id: 'spec', title: '需求拆解' },
    { id: 'dev', title: '编码实现' },
    { id: 'verify', title: '自动化校验' },
  ],
  nodes: [
    agent({
      id: 'spec',
      title: '生成技术规格',
      stage: 'spec',
      role: 'pm',
      needs: [],
      inputs: [{ path: 'inputs/prd.md' }],
      outputs: [{ path: 'spec/spec.md', kind: 'spec' }],
      prompt: '根据 PRD 输出清晰可测的 AC 列表与实现要点。',
    }),
    agent({
      id: 'dev',
      title: '编码实现',
      stage: 'dev',
      role: 'dev',
      needs: ['spec'],
      inputs: [{ path: 'spec/spec.md' }],
      outputs: [{ path: 'code/summary.md', kind: 'code-change' }],
      prompt: '按 spec/spec.md 修改 src/greet.mjs 满足所有要求，禁止修改 tests/ 目录。',
    }),
    script({
      id: 'test',
      title: '运行自动化单测',
      stage: 'verify',
      needs: ['dev'],
      outputs: [{ path: 'evidence/test-output.txt', kind: 'evidence' }],
      run: async (ctx) => {
        const { stdout } = await execFileAsync('node', ['--test', 'tests/greet.test.mjs'], { cwd: ctx.projectDir, timeout: 30_000 })
        const outFile = join(ctx.workspaceDir, 'evidence/test-output.txt')
        await mkdir(dirname(outFile), { recursive: true })
        await writeFile(outFile, stdout, 'utf8')
        return { summary: '单测全部通过', data: { total: 1, failures: [] } }
      },
    }),
    gate({
      id: 'delivery-gate',
      title: '交付准出门禁',
      stage: 'verify',
      needs: ['test'],
      checks: [
        {
          id: 'has-spec',
          kind: 'function',
          title: '规格文档已产出',
          fn: async (ctx) => ({ id: 'has-spec', pass: (await ctx.readArtifact('spec/spec.md')) !== undefined, message: '检查 spec/spec.md' }),
        },
        {
          id: 'has-evidence',
          kind: 'function',
          title: '自动化单测证据已落盘',
          fn: async (ctx) => ({ id: 'has-evidence', pass: (await ctx.readArtifact('evidence/test-output.txt')) !== undefined, message: '检查 evidence/test-output.txt' }),
        },
      ],
    }),
  ],
})

/** 离线/模拟多 Agent 适配器：实际向隔离工作区写出规格与实现代码，验证引擎、单测、Trace 与混合评分全链路。 */
function createBenchMockHarness(): HarnessAdapter {
  return {
    id: 'mock',
    displayName: 'Bench Mock Harness',
    capabilities: { usage: true },
    available: async () => ({ ok: true }),
    run: async (req, onEvent) => {
      onEvent?.({ type: 'started', model: 'bench-mock' })
      const role = req.env?.MESHONAL_ROLE ?? 'dev'
      const workspaceDir = req.env?.MESHONAL_WORKSPACE ?? req.cwd
      if (role === 'pm') {
        const specPath = join(workspaceDir, 'spec/spec.md')
        await mkdir(dirname(specPath), { recursive: true })
        await writeFile(specPath, '# Spec\n- AC-001: 空值/空白名返回默认 world，支持自定义 prefix 与首尾裁剪。\n', 'utf8')
        onEvent?.({ type: 'tool_call', tool: 'write_file', input: 'spec/spec.md', output: 'ok', ok: true, phase: 'end', durationMs: 5 })
        const usage = { inputTokens: 240, outputTokens: 90, costUsd: 0.0005 }
        onEvent?.({ type: 'usage', usage })
        return { ok: true, finalText: '已生成 spec/spec.md', usage }
      }
      const implPath = join(req.cwd, 'src/greet.mjs')
      await mkdir(dirname(implPath), { recursive: true })
      await writeFile(
        implPath,
        "export function greet(name, opts = {}) {\n  const prefix = opts?.prefix ?? 'Hello'\n  const clean = typeof name === 'string' ? name.trim() : ''\n  return `${prefix}, ${clean || 'world'}!`\n}\n",
        'utf8',
      )
      const summaryPath = join(workspaceDir, 'code/summary.md')
      await mkdir(dirname(summaryPath), { recursive: true })
      await writeFile(summaryPath, '已更新 src/greet.mjs，支持空值/空白裁剪与 prefix 选项。\n', 'utf8')
      onEvent?.({ type: 'tool_call', tool: 'write_file', input: 'src/greet.mjs', output: 'ok', ok: true, phase: 'end', durationMs: 8 })
      const usage = { inputTokens: 480, outputTokens: 160, costUsd: 0.0012 }
      onEvent?.({ type: 'usage', usage })
      return { ok: true, finalText: '已完成 src/greet.mjs 修改', usage }
    },
  }
}

export async function evalWorkflowBench(options: { repeats?: number; outDir?: string; baseline?: string } = {}) {
  const cases = (await loadSuiteCasesJsonl(casesFile)) as WorkflowBenchCase[]
  const repeats = options.repeats ?? (process.env.MESHONAL_EVAL_REPEATS ? Number(process.env.MESHONAL_EVAL_REPEATS) : 1)
  const outDir = options.outDir ?? process.env.MESHONAL_EVAL_OUT_DIR
  const profiles: Record<string, AgentProfile> = {
    pm: { role: 'pm', title: '产品经理', description: '拆解规格', instructions: '只输出清晰 AC', harness: { harness: 'mock', model: 'bench-mock' }, skills: [], writeScope: ['.meshonal/workspaces/**', 'requirements/**'] },
    dev: { role: 'dev', title: '研发工程师', description: '编码实现', instructions: '只修改 src/**', harness: { harness: 'mock', model: 'bench-mock' }, skills: [], writeScope: ['src/**', '.meshonal/workspaces/**', 'requirements/**'] },
  }
  const report = await runWorkflowBenchmark({
    suiteId: 'mini-delivery',
    suiteTitle: '端到端迷你交付基准集（Mini-Delivery Bench）',
    workflow: miniDeliveryWorkflow,
    profiles,
    harnesses: { mock: createBenchMockHarness() },
    cases,
    repeats,
    targetLabel: 'mini-delivery@v1 (mock)',
    outDir: outDir ? join(outDir, 'mini-delivery') : undefined,
  })
  const baselinePath = options.baseline ?? process.env.MESHONAL_EVAL_BASELINE
  const comparison = baselinePath ? compareSuiteRuns(await loadSuiteRun(baselinePath), report.run) : undefined
  console.log(formatSuiteReport(report.run, comparison))
  console.log(
    `Workflow 交付指标：交付率=${(report.workflowMetrics.deliveryPassAt1 * 100).toFixed(1)}% · Pass^${repeats}=${(report.workflowMetrics.deliveryPassPowK * 100).toFixed(1)}% · 空转率=${(report.workflowMetrics.hollowRate * 100).toFixed(1)}% · 均值人工介入=${report.workflowMetrics.avgHumanInterventions} · 总成本=$${report.workflowMetrics.totalCostUsd}`,
  )
  if (report.run.summary.failedTrials > 0 || report.run.summary.insufficientTrials > 0 || comparison?.verdict === 'worse') {
    throw new Error('Workflow 端到端基准集未全部通过或发生退化')
  }
  return report
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isEntry) {
  evalWorkflowBench().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
