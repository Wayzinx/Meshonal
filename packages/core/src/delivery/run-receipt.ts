import { resolve } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { DeliveryReceipt, GateCheckResult, RunId, TestedCode } from '../types.js'
import { isObject } from '../insights/artifacts.js'
import { originLabel } from '../insights/outcome.js'
import { releaseDecision } from '../insights/release.js'
import { loadRunGraph } from '../store/run-graph.js'
import { commitTree, sourceDir, SUMMARY_PATH } from './code-state.js'
import { buildDeliveryReceipt } from './receipt.js'

interface AcceptanceDetail { ac: string; pass: boolean; cases: Array<{ id: string; pass: boolean }> }
const isAcceptance = (value: unknown): value is AcceptanceDetail[] => Array.isArray(value) && value.length > 0
  && value.every((item) => isObject(item) && typeof item.ac === 'string' && Array.isArray(item.cases))

/** 用例测的内容对应哪个提交：执行时的 HEAD、之后在同一个工作树里提交的 HEAD，或指定的提交；内容不一致就不能绑。 */
async function testedCommit(stores: ProjectStores, tested: TestedCode, head?: string): Promise<{ commit: string; tree: string }> {
  if (head && !/^[a-f0-9]{7,40}$/i.test(head)) throw new Error(`提交号不合法：${head}`)
  const repo = stores.config.repos?.find((item) => item.id === tested.repo)
  const worktree = resolve(stores.projectDir, tested.dir)
  // 工作树可能已经回收，绑定仓库里还查得到同一个提交
  const dirs = [worktree, ...(repo ? [sourceDir(stores, repo)] : [])]
  const refs = head ? dirs.map((dir) => [dir, head]) : [...dirs.map((dir) => [dir, tested.head]), [worktree, 'HEAD']]
  const found = (await Promise.all(refs.map(([dir, ref]) => commitTree(dir!, ref!)))).filter((item) => item !== undefined)
  const same = found.find((item) => item.tree === tested.tree || item.tree === tested.treeAfter)
  if (same) return same
  if (!found.length) throw new Error(`本机找不到提交 ${(head ?? tested.head).slice(0, 7)}，先把这个分支拉到本机`)
  throw new Error(head ? `提交 ${head.slice(0, 7)} 的内容和跑用例时的不一样，要在这个提交上重跑用例`
    : '跑用例时有没提交的改动：先提交，内容不变就不用重跑')
}

/**
 * 由一次运行的交付校验结果生成回执（docs/design/50 §5）。只认平台执行的用例，且提交的内容必须就是跑用例时的内容。
 * 缺条件时抛错说明缺什么。
 */
export async function runReceipt(stores: ProjectStores, runId: RunId, head?: string): Promise<DeliveryReceipt> {
  const [run, snapshot] = await Promise.all([stores.runs.get(runId), stores.runs.getWorkflow(runId)])
  if (!run || !snapshot) throw new Error(`运行不存在：${runId}`)
  const refuse = (why: string): never => { throw new Error(`出不了回执：${why}`) }

  const last = Object.values(run.nodes).flatMap((node) => {
    const checks = isObject(node.result) && Array.isArray(node.result.checks) ? node.result.checks as GateCheckResult[] : []
    return checks.flatMap((check) => isAcceptance(check.details) ? [{ node, check, details: check.details }] : [])
  }).sort((a, b) => (a.node.endedAt ?? '').localeCompare(b.node.endedAt ?? '')).at(-1)
  if (!last) return refuse('这次运行没有做过交付校验（门禁里的 acceptance 检查）')
  if (last.node.status === 'stale') refuse('交付校验已经过期，要重跑')
  if (!last.check.pass) refuse(last.check.message ?? '交付校验没有通过')

  const { evidence } = last.check
  if (!evidence) return refuse('交付校验没有用例汇总')
  if (evidence.by !== 'platform') refuse(`用例结果是「${originLabel(evidence)}」，不是平台执行的`)
  if (!evidence.tested) return refuse('没有记下测的是哪个提交，执行用例的脚本要用 withTestedCode 包起来')
  const summary = (await stores.workspaces.listArtifacts(run.requirementId)).find((record) => record.path === SUMMARY_PATH)
  if (summary?.versions.some((version) => version.version > (evidence.version ?? 0) && version.producedBy?.runId === runId)) refuse('交付校验之后又重跑过用例，要再过一遍交付校验')
  const decision = await releaseDecision(stores, run.requirementId, run, snapshot)
  if (decision?.verdict === 'blocked') refuse(`这次运行的结论是不准出（${decision.label}）`)

  const { commit, tree } = await testedCommit(stores, evidence.tested, head).catch((error: Error) => refuse(error.message))
  const reviews = (await loadRunGraph(stores, runId)).filter((node) => node.kind === 'review' && run.nodes[node.id]?.status === 'succeeded')
  return buildDeliveryReceipt({
    head: commit, tree, patchId: evidence.tested.patchId, requirementId: run.requirementId, runId,
    checks: {
      acTotal: last.details.length,
      acVerified: last.details.filter((item) => item.pass).length,
      testsPassed: new Set(last.details.flatMap((item) => item.cases.filter((testCase) => testCase.pass).map((testCase) => testCase.id))).size,
      reviewPasses: reviews.length,
      gateEditsClean: !last.check.gateEdits?.strong,
    },
  })
}

/** 回执和本机的运行记录逐项比；一致时返回空表。 */
export async function receiptMismatches(stores: ProjectStores, receipt: DeliveryReceipt): Promise<string[]> {
  let local: DeliveryReceipt
  try { local = await runReceipt(stores, receipt.runId, receipt.head) } catch (error) { return [(error as Error).message] }
  const facts = ({ head, tree, patchId, requirementId, checks }: DeliveryReceipt): Record<string, unknown> => ({ head, tree, patchId, requirementId, ...checks })
  const claimed = facts(receipt), actual = facts(local)
  return [...new Set([...Object.keys(claimed), ...Object.keys(actual)])].filter((key) => JSON.stringify(claimed[key]) !== JSON.stringify(actual[key]))
    .map((key) => `${key}：回执写的是 ${JSON.stringify(claimed[key])}，运行记录是 ${JSON.stringify(actual[key])}`)
}
