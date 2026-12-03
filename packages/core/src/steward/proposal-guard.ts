import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Proposal } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import { isEnoent, readJsonFile } from '../store/fs-utils.js'

type ApplyingProposal = Proposal & { applying?: boolean; applyingAt?: string }

/** 管家提案可能落在单空间（.meshonal/steward）或空间根目录（.steward）两种位置。 */
async function proposalRoots(stores: ProjectStores): Promise<string[]> {
  return [...new Set([join(stores.meshonalDir, 'steward'), join(dirname(stores.projectDir), '.steward')])]
}

/** 与 server/src/space.ts 同一口径：没写 space.id 的老空间按目录名（去掉归档时间戳）。 */
const projectSpaceId = (stores: ProjectStores): string =>
  stores.config.space?.id ?? basename(stores.projectDir).replace(/@\d{8}-\d{6}$/, '')

/** 只认这个空间（或没有指定空间的系统级步骤）的提案，别的空间同名 workflow 不能拦住这里。 */
function inSpace(step: Proposal['steps'][number], spaceId: string): boolean {
  return step.spaceId === undefined || step.spaceId === spaceId
}

/**
 * 人批准后正在执行的提案：状态在决定执行前会先落成 failed（防进程中断重复执行），
 * 所以不能只看 status=pending；用 applying 标记和短时效区分"已批准正在应用"与"待批准"。
 * 超过 15 分钟的标记视为中断残留，重新按普通提案处理。
 */
function applying(proposal: ApplyingProposal): boolean {
  if (proposal.applying !== true) return false
  const at = proposal.applyingAt ? Date.parse(proposal.applyingAt) : NaN
  return Number.isFinite(at) && Date.now() - at < 15 * 60_000
}

async function proposals(stores: ProjectStores): Promise<ApplyingProposal[]> {
  const rows: ApplyingProposal[] = []
  for (const root of await proposalRoots(stores)) {
    let users
    try { users = await readdir(root, { withFileTypes: true }) } catch (error) { if (isEnoent(error)) continue; throw error }
    for (const user of users) {
      if (!user.isDirectory()) continue
      let files
      try { files = await readdir(join(root, user.name, 'proposals')) } catch (error) { if (isEnoent(error)) continue; throw error }
      for (const file of files) {
        if (!file.endsWith('.json')) continue
        const proposal = await readJsonFile<ApplyingProposal>(join(root, user.name, 'proposals', file))
        if (proposal) rows.push(proposal)
      }
    }
  }
  return rows
}

const createsWorkflow = (proposal: ApplyingProposal, workflowId: string, spaceId: string): boolean =>
  proposal.steps.some((step) => step.kind === 'command' && step.commandId === 'workflow.create'
    && step.input.workflowId === workflowId && inSpace(step, spaceId))

export async function pendingWorkflowCreateProposals(stores: ProjectStores, workflowId?: string): Promise<Proposal[]> {
  const spaceId = projectSpaceId(stores)
  return (await proposals(stores)).filter((proposal) =>
    proposal.status === 'pending' && !applying(proposal)
    && proposal.steps.some((step) => step.kind === 'command' && step.commandId === 'workflow.create'
      && inSpace(step, spaceId) && (!workflowId || step.input.workflowId === workflowId)))
}

/** 自动续跑前用：有任何待批准的流程新建提案就先停下，等人处理。 */
export async function hasPendingWorkflowCreate(stores: ProjectStores): Promise<boolean> {
  return (await pendingWorkflowCreateProposals(stores)).length > 0
}

/**
 * 只统计真正依赖当前需求的待批提案：别的空间、别的需求（或没有 requirementId 的空间级提案）
 * 不能把当前目标的持续推进拦住。workflow.create 仍由 run.start 前的 workflowCreationBlock 把关。
 */
export async function pendingRequirementProposals(stores: ProjectStores, requirementId: string): Promise<Proposal[]> {
  const spaceId = projectSpaceId(stores)
  return (await proposals(stores)).filter((proposal) =>
    proposal.status === 'pending' && !applying(proposal)
    && proposal.steps.some((step) => step.kind === 'command' && step.input.requirementId === requirementId && inSpace(step, spaceId)))
}

export async function hasPendingRequirementProposal(stores: ProjectStores, requirementId: string): Promise<boolean> {
  return (await pendingRequirementProposals(stores, requirementId)).length > 0
}

export interface WorkflowCreationBlock {
  status: Proposal['status']
  title: string
  proposalId: string
}

/**
 * run.start 前的流程新建闸门：待批准一定拦；已拒绝/失效且流程文件还不存在时也拦，
 * 让人看到"提案没通过"而不是一个含糊的"workflow 不存在"。流程已经存在则只拦 pending。
 * 人已批准、正在应用（applying）的提案不拦它自己的 run.start。
 */
export async function workflowCreationBlock(stores: ProjectStores, workflowId: string, exists: boolean): Promise<WorkflowCreationBlock | undefined> {
  const spaceId = projectSpaceId(stores)
  const matches = (await proposals(stores))
    .filter((proposal) => !applying(proposal) && createsWorkflow(proposal, workflowId, spaceId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const latest = matches.at(-1)
  if (!latest) return undefined
  if (latest.status === 'pending') return { status: latest.status, title: latest.title, proposalId: latest.id }
  if (!exists && ['rejected', 'stale', 'failed'].includes(latest.status)) return { status: latest.status, title: latest.title, proposalId: latest.id }
  return undefined
}
