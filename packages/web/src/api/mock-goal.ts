import type { GoalCriterion, GoalDriveView, GoalEvidence, ReleaseBasis, Requirement, RequirementFlow, RequirementGoalView, RequirementOutcome } from '@meshonal/core'
import type { MockDb, MockRun } from './mock-data'
import type { GoalSource } from './source-goal'

const human = (id: string) => ({ type: 'human' as const, id })

/** 演示需求的验收标准；evidence 是已登记的证据产物，没列出的需求按"没写验收标准"展示。 */
const CRITERIA: Record<string, Array<{ text: string; evidence?: string }>> = {
  'REQ-001': [
    { text: '正常名字返回 Hello, {name}!', evidence: 'cases/TC-GREET-001.json' },
    { text: '空名字和全空白名字返回 Hello, stranger!', evidence: 'evidence/TC-GREET-002/result.json' },
  ],
  'REQ-002': [
    { text: '导出的 CSV 和当前筛选结果一致' },
    { text: '金额保留两位小数，文件带 UTF-8 BOM，Excel 打开不乱码', evidence: 'spec/spec.md' },
    { text: '超过 1 万行时分片导出并提示进度' },
  ],
  'REQ-004': [{ text: '过期前 24 小时 ±10 分钟内发出提醒' }, { text: '同一张券只提醒一次' }, { text: '跨时区用户按本地时间计算' }],
}

/** 演示：一个在跑，一个停下来等人。 */
const DRIVE: Record<string, GoalDriveView> = {
  'REQ-002': { enabled: true, version: 1, phase: 'working', reason: '运行 run-20261104-0002 正在执行，等待结果', failures: 0, stagnant: 0, lastAction: 'start_run' },
  'REQ-004': { enabled: true, version: 1, phase: 'idle', reason: 'Lead 上一回合只回了话，没有下一步动作', failures: 0, stagnant: 1, lastAction: '纯回复' },
}

/** 演示数据的目标视图：和 core 的 readGoalView 同形；已交付的需求视为由负责人验收过。 */
export function mockGoal(db: MockDb, r: Requirement): RequirementGoalView {
  const criteria: GoalCriterion[] = (CRITERIA[r.id] ?? []).map((c, i) => {
    const version = c.evidence && db.artifacts.get(r.id)?.find((a) => a.path === c.evidence)?.versions.at(-1)
    const evidence: GoalEvidence[] = version ? [{ path: c.evidence!, version: version.version, sha256: version.sha256, runId: version.producedBy?.runId, at: version.createdAt, by: version.author }] : []
    return { id: `AC-${i + 1}`, text: c.text, required: true, status: evidence.length ? 'met' : 'pending', evidence }
  })
  const met = criteria.filter((c) => c.status === 'met').length, total = criteria.length
  const accepted = r.status === 'delivered'
  return {
    requirementId: r.id, version: total ? 1 : 0, objective: r.title, criteria, source: total ? 'human' : 'legacy', legacy: !total,
    status: accepted ? 'accepted' : 'active',
    ...(accepted ? { acceptance: { by: human(r.owner ?? 'wayne'), at: r.updatedAt, version: 1, criteriaHash: '', note: '2/2 通过；接口层空参数用例记到下一迭代' } } : {}),
    createdAt: r.createdAt, updatedAt: r.updatedAt, definedAt: r.createdAt,
    completion: { met, total, percent: total ? Math.round((met / total) * 100) : 0 },
    awaitingAcceptance: false, evidenceIssues: [], humanConfirmedPrimary: false,
    drive: DRIVE[r.id] ?? { enabled: false, version: 0, phase: 'idle', failures: 0, stagnant: 0 },
  }
}

/** 流程、验收、准出三个结论（docs/design/48 §1），和 core 的 requirementLifecycle 同一口径。 */
export function mockOutcome(r: Requirement, goal: RequirementGoalView, run: MockRun | undefined, interrupted: boolean): RequirementOutcome {
  const { met, total } = goal.completion, accepted = goal.acceptance
  return {
    flow: flowOf(run, interrupted),
    acceptance: accepted ? { status: 'accepted', met, total, by: r.owner, at: accepted.at } : { status: !total ? 'none' : met === total ? 'ready' : 'pending', met, total },
    ...(accepted && run ? { release: { verdict: 'pass' as const, label: '准出', source: 'signoff' as const, runId: run.state.runId, nodeId: 'acceptance', at: accepted.at, basis: mockBasis(run, accepted.at) } } : {}),
  }
}

/** 准出依据（docs/design/50 §3）：演示数据里的用例都由脚本节点在集成工作树里跑。 */
function mockBasis(run: MockRun, at: string): ReleaseBasis {
  const dir = `.meshonal/worktrees/${run.state.runId}/integration`
  return { level: 'platform', evidence: [{ path: 'evidence/summary.json', by: 'platform', runId: run.state.runId, nodeId: 'dev-test-loop/run-cases', at,
    tested: { repo: 'shop-api', dir, head: '4f1c9e27b0d85a3c6e9f1a2b7d4c8e5f60a1b3c9', tree: '9b2d7e41c06f8a5d3e1b4c7f2a9d6e8b05c3f1a7', at } }] }
}

function flowOf(run: MockRun | undefined, interrupted: boolean): RequirementFlow {
  if (!run) return 'none'
  const { status } = run.state
  if (status === 'succeeded') return 'finished'
  if (status === 'failed' || status === 'cancelled' || run.graph.nodes.some((n) => n.status === 'blocked' || n.status === 'failed')) return 'blocked'
  if (status === 'waiting_human' || run.graph.nodes.some((n) => n.status === 'waiting_human')) return 'waiting'
  return interrupted ? 'interrupted' : 'running'
}

/** 演示数据只读（api/demo.ts 会先拦下来），写操作不在内存里模拟。 */
const readonly = () => Promise.reject(new Error('演示数据是只读的'))
export const mockGoalWrites: GoalSource = { updateGoal: readonly, addGoalEvidence: readonly, acceptGoal: readonly, reopenGoal: readonly, setGoalDrive: readonly }
