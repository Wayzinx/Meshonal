import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareSuiteRuns,
  formatSuiteReport,
  fromStewardMessage,
  initProject,
  loadSuiteCasesJsonl,
  loadSuiteRun,
  openProject,
  runEvalSuite,
  StewardAgent,
  type EvalSuiteRun,
} from '@meshonal/core'
import { createStewardDeps } from '@meshonal/server'

const here = dirname(fileURLToPath(import.meta.url))
const casesFile = join(here, 'offline-cases.jsonl')

/** 离线确定性基准套件：走真实存储、离线工具、消息持久化与统一 Trace + 混合 Grader，不调用模型。 */
export async function evalSoloOffline(options: { repeats?: number; outDir?: string; baseline?: string } = {}): Promise<EvalSuiteRun> {
  const cases = await loadSuiteCasesJsonl(casesFile)
  const repeats = options.repeats ?? (process.env.MESHONAL_EVAL_REPEATS ? Number(process.env.MESHONAL_EVAL_REPEATS) : 1)
  const outDir = options.outDir ?? process.env.MESHONAL_EVAL_OUT_DIR

  const run = await runEvalSuite(
    {
      id: 'steward-offline',
      title: '管家离线确定性基准集',
      kind: 'steward',
      defaultRepeats: repeats,
      cases,
    },
    async (testCase) => {
      const root = await mkdtemp(join(tmpdir(), 'meshonal-solo-eval-'))
      const agent = new StewardAgent(createStewardDeps({ spacesDir: root }, 'solo-eval'), 'solo-eval')
      try {
        for (const id of ['shop', 'other']) {
          const stores = await initProject(join(root, id), { name: id })
          await stores.workspaces.createRequirement({ id: 'REQ-002', title: id === 'shop' ? '订单导出报表支持 CSV' : '修改地址' })
          await stores.runs.create(
            {
              runId: 'run-0002',
              workflowId: 'delivery',
              workflowVersion: '1',
              requirementId: 'REQ-002',
              status: 'running',
              startedAt: new Date().toISOString(),
              nodes: { judge: { id: 'judge', status: 'running', attempts: 1, outputs: [] } },
              args: {},
              expansions: [],
            },
            {
              id: 'delivery',
              title: '交付流程',
              version: '1',
              stages: [{ id: 'dev', title: '研发测试' }],
              nodes: [{ id: 'judge', title: '失败判决', kind: 'judge', needs: [], stage: 'dev' }],
            },
          )
        }
        if (testCase.input.setup === 'duplicateTitle') {
          const other = await openProject(join(root, 'other'))
          await other.workspaces.updateRequirement('REQ-002', { title: '订单导出报表支持 CSV' })
        }
        const text = String(testCase.input.text ?? '')
        const message = await agent.ask({ text })
        const saved = (await agent.store.messages(message.threadId)).find((item) => item.id === message.id)
        const persistedBlocksMatch = JSON.stringify(saved?.blocks ?? []) === JSON.stringify(message.blocks ?? [])
        const trace = (await agent.getTrace(message.id)) ?? fromStewardMessage(message, { userText: text })
        return {
          text: message.text,
          structured: {
            status: message.status,
            offline: message.offline,
            blocks: saved?.blocks ?? message.blocks ?? [],
            persistedBlocksMatch,
            recipeKey: message.recipeKey,
            traceId: message.traceId,
          },
          trace,
        }
      } finally {
        await agent.drain()
        agent.close()
        await rm(root, { recursive: true, force: true })
      }
    },
    {
      repeats,
      targetLabel: 'steward-offline',
      outDir: outDir ? join(outDir, 'steward-offline') : undefined,
    },
  )

  const baselinePath = options.baseline ?? process.env.MESHONAL_EVAL_BASELINE
  const comparison = baselinePath ? compareSuiteRuns(await loadSuiteRun(baselinePath), run) : undefined
  console.log(formatSuiteReport(run, comparison))
  if (run.summary.failedTrials > 0 || run.summary.insufficientTrials > 0) {
    throw new Error(`管家离线基准集未全部通过（pass=${run.summary.passedTrials}/${run.summary.totalTrials}）`)
  }
  return run
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isEntry) {
  evalSoloOffline().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
