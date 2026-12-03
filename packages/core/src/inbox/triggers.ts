import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectStores } from '../interfaces.js'
import type { ThreadSubscription, TriggerItem } from '../types.js'
import { appendLine, isEnoent, readJsonFile, readJsonLines, writeFileAtomic } from '../store/fs-utils.js'
import { withFileLock } from '../store/file-lock.js'

const DEFAULT_SPILL_THRESHOLD = 700
const INLINE_PREVIEW_CHARS = 400

function inboxDir(meshonalDir: string): string {
  return join(meshonalDir, 'inbox')
}

export async function listThreadSubscriptions(meshonalDir: string): Promise<ThreadSubscription[]> {
  const data = await readJsonFile<{ subscriptions: ThreadSubscription[] }>(join(inboxDir(meshonalDir), 'subscriptions.json'))
  return Array.isArray(data?.subscriptions) ? data.subscriptions : []
}

export async function subscribeThread(meshonalDir: string, sub: Omit<ThreadSubscription, 'createdAt'>): Promise<ThreadSubscription> {
  const file = join(inboxDir(meshonalDir), 'subscriptions.json')
  await mkdir(inboxDir(meshonalDir), { recursive: true })
  return withFileLock(file, async () => {
    const list = (await listThreadSubscriptions(meshonalDir)).filter((item) => item.threadKey !== sub.threadKey)
    const created: ThreadSubscription = { ...sub, createdAt: new Date().toISOString() }
    list.push(created)
    await writeFileAtomic(file, `${JSON.stringify({ subscriptions: list }, null, 2)}\n`)
    return created
  })
}

export async function unsubscribeThread(meshonalDir: string, threadKey: string): Promise<void> {
  const file = join(inboxDir(meshonalDir), 'subscriptions.json')
  await withFileLock(file, async () => {
    const list = (await listThreadSubscriptions(meshonalDir)).filter((item) => item.threadKey !== threadKey)
    await mkdir(inboxDir(meshonalDir), { recursive: true })
    await writeFileAtomic(file, `${JSON.stringify({ subscriptions: list }, null, 2)}\n`)
  })
}

export async function readSpillPayload(meshonalDir: string, spillId: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(spillId)) throw new Error(`无效的 spillId：${spillId}`)
  try {
    return await readFile(join(inboxDir(meshonalDir), 'spills', `${spillId}.txt`), 'utf8')
  } catch (err) {
    if (isEnoent(err)) return undefined
    throw err
  }
}

/**
 * 统一 Trigger Inbox 入站分流（docs/design/41 §3.4）：
 * - 幂等键去重；
 * - 按来源策略分级（respond / candidate / ignore）；
 * - 命中已订阅线程时绕过全局管家直接路由给对应 Lead/Worker；
 * - 超过阈值（默认 700 字符）的正文内联前 400 字摘要，全文溢写到 spills/ 按 `meshonal show <spillId>` 读取。
 */
export async function ingestTrigger(
  stores: ProjectStores,
  input: { source: string; text: string; threadKey?: string; idempotencyKey?: string; from?: string },
): Promise<{ item: TriggerItem; duplicate: boolean; bypassedSteward: boolean }> {
  const file = join(inboxDir(stores.meshonalDir), 'triggers.jsonl')
  await mkdir(inboxDir(stores.meshonalDir), { recursive: true })

  return withFileLock(file, async () => {
    const existing = await readJsonLines<TriggerItem>(file)
    if (input.idempotencyKey) {
      const dup = existing.find((e) => e.idempotencyKey === input.idempotencyKey)
      if (dup) return { item: dup, duplicate: true, bypassedSteward: Boolean(dup.routedTo && dup.routedTo !== 'steward') }
    }

    const inboxCfg = stores.config.inbox
    const policy = inboxCfg?.sourcePolicies?.[input.source] ?? inboxCfg?.defaultPolicy ?? 'candidate'
    const spillThreshold = inboxCfg?.spillThresholdChars ?? DEFAULT_SPILL_THRESHOLD

    let preview = input.text
    let spillId: string | undefined
    if (input.text.length > spillThreshold) {
      spillId = `spl_${randomUUID().slice(0, 12)}`
      const spillsDir = join(inboxDir(stores.meshonalDir), 'spills')
      await mkdir(spillsDir, { recursive: true })
      await writeFileAtomic(join(spillsDir, `${spillId}.txt`), input.text)
      preview = `${input.text.slice(0, INLINE_PREVIEW_CHARS)}…\n[已溢写全文 ${input.text.length} 字符，执行 meshonal show ${spillId} 查看]`
    }

    const subs = await listThreadSubscriptions(stores.meshonalDir)
    const sub = input.threadKey ? subs.find((s) => s.threadKey === input.threadKey) : undefined
    const routedTo = policy === 'ignore' ? undefined : sub ? `${sub.targetKind}:${sub.targetId}` : policy === 'respond' ? 'steward' : undefined

    const item: TriggerItem = {
      id: `trg_${randomUUID().slice(0, 10)}`,
      source: input.source,
      ...(input.threadKey ? { threadKey: input.threadKey } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.from ? { from: input.from } : {}),
      policy,
      preview,
      ...(spillId ? { spillId } : {}),
      totalChars: input.text.length,
      ...(routedTo ? { routedTo } : {}),
      receivedAt: new Date().toISOString(),
    }
    await appendLine(file, JSON.stringify(item))
    return { item, duplicate: false, bypassedSteward: Boolean(sub && policy !== 'ignore') }
  })
}

/** 构造 <=180 字的 3 级目标谱系（空间目标 → 需求目标 → 当前节点目标，docs/design/41 §3.3）。 */
export async function formatGoalAncestry(
  stores: ProjectStores,
  requirementId: string,
  nodeGoal?: string,
): Promise<string | undefined> {
  const req = await stores.workspaces.getRequirement(requirementId)
  if (!req) return undefined
  const obj = req.objectiveId ? stores.config.project.objectives?.find((o) => o.id === req.objectiveId) : undefined
  const parts: string[] = []
  if (obj) parts.push(`空间目标：${obj.title}`)
  parts.push(`需求：${req.id} ${req.title}`)
  if (nodeGoal?.trim()) parts.push(`本节点：${nodeGoal.trim()}`)
  return parts.join(' → ').slice(0, 180)
}

export class CheckoutConflictError extends Error {
  constructor(readonly requirementId: string, readonly holder: string) {
    super(`需求 ${requirementId} 已被 ${holder} 原子认领（409 Conflict）`)
    this.name = 'CheckoutConflictError'
  }
}

interface CheckoutLease {
  holder: string
  token: string
  expiresAt: string
}

/** 原子认领需求执行锁（docs/design/41 §3.3），防多源并发双跑。 */
export async function checkoutRequirementLease(
  meshonalDir: string,
  requirementId: string,
  holder: string,
  ttlMs = 120_000,
): Promise<{ token: string; expiresAt: string }> {
  const dir = join(meshonalDir, 'checkouts')
  const file = join(dir, `${requirementId}.json`)
  await mkdir(dir, { recursive: true })
  return withFileLock(file, async () => {
    const existing = await readJsonFile<CheckoutLease>(file)
    const now = Date.now()
    if (existing && Date.parse(existing.expiresAt) > now && existing.holder !== holder) {
      throw new CheckoutConflictError(requirementId, existing.holder)
    }
    const token = randomUUID()
    const expiresAt = new Date(now + ttlMs).toISOString()
    await writeFileAtomic(file, `${JSON.stringify({ holder, token, expiresAt }, null, 2)}\n`)
    return { token, expiresAt }
  })
}

export async function releaseRequirementLease(meshonalDir: string, requirementId: string, token: string): Promise<void> {
  const file = join(meshonalDir, 'checkouts', `${requirementId}.json`)
  await withFileLock(file, async () => {
    const existing = await readJsonFile<CheckoutLease>(file)
    if (!existing || existing.token !== token) return
    await writeFileAtomic(file, `${JSON.stringify({ holder: existing.holder, token, expiresAt: new Date(0).toISOString() }, null, 2)}\n`)
  })
}
