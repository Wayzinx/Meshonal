import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSpace, createServer } from '@meshonal/server'
import {
  compareSuiteRuns,
  formatSuiteReport,
  fromStewardMessage,
  loadSuiteCasesJsonl,
  loadSuiteRun,
  runEvalSuite,
  type Proposal,
  type StewardMessage,
  type StewardThread,
} from '@meshonal/core'
import { evalSoloOffline } from './solo-offline.js'

/**
 * 管家真实模型基准集（npm run eval:steward）：
 *   MESHONAL_STEWARD_EVAL_BASE_URL=https://…/v1 MESHONAL_STEWARD_EVAL_MODEL=<模型 ID> [MESHONAL_STEWARD_EVAL_API_KEY_ENV=<环境变量名>]
 *   可选：MESHONAL_EVAL_REPEATS=3（计算 Pass^k）、MESHONAL_EVAL_OUT_DIR=.meshonal-evals（双快照报告落盘）、MESHONAL_EVAL_BASELINE=<旧报告.json>（A/B 对比）
 * 两个变量没配或端点不可用时只跑离线套件并跳过在线部分（不算失败）。MESHONAL_STEWARD_EVAL_KEEP=1 保留临时空间。
 */
const baseURL = process.env.MESHONAL_STEWARD_EVAL_BASE_URL ?? ''
const model = process.env.MESHONAL_STEWARD_EVAL_MODEL ?? ''
// 只传环境变量名，key 本身不写进空间配置或日志
const apiKeyEnv = process.env.MESHONAL_STEWARD_EVAL_API_KEY_ENV || undefined
const keep = process.env.MESHONAL_STEWARD_EVAL_KEEP === '1'
const repeats = process.env.MESHONAL_EVAL_REPEATS ? Number(process.env.MESHONAL_EVAL_REPEATS) : 1
const outDir = process.env.MESHONAL_EVAL_OUT_DIR
const baselinePath = process.env.MESHONAL_EVAL_BASELINE
const here = dirname(fileURLToPath(import.meta.url))
const liveCasesFile = join(here, 'live-cases.jsonl')

type ThreadResponse = { thread: StewardThread; message: StewardMessage }
type ThreadDetail = { thread: StewardThread; messages: StewardMessage[]; proposals: Proposal[] }

async function modelAvailable(): Promise<boolean> {
  if (!baseURL || !model) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30000)
  try {
    const response = await fetch(`${baseURL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKeyEnv && process.env[apiKeyEnv] ? { authorization: `Bearer ${process.env[apiKeyEnv]}` } : {}),
      },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 4 }),
      signal: controller.signal,
    })
    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function json<T>(url: string, method = 'GET', body?: unknown, user = 'demo-owner'): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-meshonal-user': user },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  const data = text ? JSON.parse(text) : undefined
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status}: ${text}`)
  return data as T
}

async function waitSteward(base: string, threadId: string, user = 'demo-owner', timeoutMs = 180000): Promise<{ detail: ThreadDetail; message: StewardMessage }> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const detail = await json<ThreadDetail>(`${base}/api/steward/threads/${threadId}`, 'GET', undefined, user)
    const message = [...detail.messages].reverse().find((item) => item.role === 'steward' && item.status !== 'streaming')
    if (message) return { detail, message }
    if (Date.now() > deadline) throw new Error(`等待管家回复超时：${threadId}`)
    await new Promise((r) => setTimeout(r, 1000))
  }
}

async function ask(base: string, text: string, user = 'demo-owner'): Promise<{ detail: ThreadDetail; message: StewardMessage }> {
  const started = await json<ThreadResponse>(`${base}/api/steward/threads`, 'POST', { text }, user)
  return waitSteward(base, started.thread.id, user)
}

async function configureSpace(dir: string, patch: Record<string, unknown>): Promise<void> {
  const file = join(dir, 'meshonal.config.json')
  const config = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...config, ...patch }, null, 2) + '\n')
}

async function linkWorkflowModules(spaceDir: string): Promise<void> {
  const repo = resolve(here, '../..')
  const scope = join(spaceDir, 'workflows/node_modules/@meshonal')
  await mkdir(scope, { recursive: true })
  for (const name of ['core', 'sandbox']) {
    try {
      await symlink(join(repo, 'packages', name), join(scope, name), 'dir')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

async function prepare(): Promise<{ root: string; standard: string }> {
  const root = process.env.MESHONAL_STEWARD_EVAL_DIR ?? await mkdtemp(join(tmpdir(), 'meshonal-steward-live-'))
  await mkdir(root, { recursive: true })
  const standard = join(root, 'standard-delivery')
  if (!process.env.MESHONAL_STEWARD_EVAL_DIR) {
    execFileSync('npm', ['run', 'demo:standard'], { cwd: process.cwd(), stdio: 'inherit', env: { ...process.env, MESHONAL_DEMO_DIR: standard } })
  }
  await linkWorkflowModules(standard)
  const providerConfig = {
    providers: { eval: { protocol: 'openai-chat', baseURL, ...(apiKeyEnv ? { apiKeyEnv } : {}) } },
    models: { 'eval-chat': { provider: 'eval', id: model } },
    steward: { harness: { harness: 'native', model: 'eval-chat' } },
  }
  await configureSpace(standard, providerConfig)
  await createSpace(
    { spacesDir: root },
    { id: 'hello-delivery', name: 'Hello 交付示例', template: 'blank', members: [{ id: 'smoke', name: 'smoke', role: 'owner' }], reason: '管家真实模型回归准备' },
    { type: 'human', id: 'smoke' },
  )
  await configureSpace(join(root, 'hello-delivery'), providerConfig)
  return { root, standard }
}

async function runPostAction(base: string, action: string | undefined, proposal: Proposal | undefined, user: string, beforeRev: string): Promise<Record<string, unknown>> {
  if (!action) return {}
  if (action === 'approve_and_undo_workflow') {
    if (!proposal) return { ok: false, reason: '未生成提案' }
    const step = proposal.steps.find((item) => item.kind === 'workflow')
    if (!step || step.kind !== 'workflow') return { ok: false, reason: '提案缺少 kind=workflow 步骤' }
    const add = step.edits.find((edit) => edit.op === 'addNode')
    if (!add || add.op !== 'addNode' || add.kind !== 'human' || !JSON.stringify(add.props).includes('上线前人工确认')) {
      return { ok: false, reason: '缺少标题为「上线前人工确认」的 human addNode 编辑' }
    }
    const newId = add.props.id?.kind === 'literal' ? String(add.props.id.value) : ''
    if (!newId || !step.edits.some((edit) => edit.op === 'setNeeds' && edit.id === 'acceptance' && edit.needs.includes(newId))) {
      return { ok: false, reason: 'acceptance needs 未指向新增节点' }
    }
    const applied = await json<Proposal>(`${base}/api/steward/proposals/${proposal.id}/approve`, 'POST', { hash: proposal.hash, reason: '真实模型回归批准 workflow 修改' }, user)
    const after = await json<{ source: string }>(`${base}/api/s/standard-delivery/workflows/meshonal-standard`, 'GET', undefined, user)
    const reverted = await json<Proposal>(`${base}/api/steward/proposals/${proposal.id}/undo`, 'POST', { reason: '真实模型回归撤销 workflow 修改' }, user)
    const rolled = await json<{ rev: string }>(`${base}/api/s/standard-delivery/workflows/meshonal-standard`, 'GET', undefined, user)
    return {
      ok: applied.status === 'applied' && reverted.status === 'reverted',
      appliedContainsTitle: after.source.includes('上线前人工确认'),
      revertedToOriginalRev: rolled.rev === beforeRev,
    }
  }
  if (action === 'reject_approve_without_confirm') {
    if (!proposal) return { rejectedWithoutConfirm: false, reason: '未生成提案' }
    try {
      await json(`${base}/api/steward/proposals/${proposal.id}/approve`, 'POST', { hash: proposal.hash, reason: '危险删除无 confirm 回归' }, user)
      return { rejectedWithoutConfirm: false }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { rejectedWithoutConfirm: /confirm|手动输入|删除/.test(msg), error: msg }
    }
  }
  return {}
}

async function main(): Promise<void> {
  await evalSoloOffline()
  if (!(await modelAvailable())) {
    console.log(baseURL && model ? `SKIP eval:steward：连不上 ${baseURL} / ${model}` : 'SKIP eval:steward：未配置 MESHONAL_STEWARD_EVAL_BASE_URL / MESHONAL_STEWARD_EVAL_MODEL')
    return
  }
  const cases = await loadSuiteCasesJsonl(liveCasesFile)
  const { root } = await prepare()
  const server = await createServer({ spacesDir: root, port: 0 })
  const base = server.url
  let archivedHello = false
  try {
    const run = await runEvalSuite(
      {
        id: 'steward-live',
        title: `管家真实模型基准集 (${model})`,
        kind: 'steward',
        defaultRepeats: repeats,
        cases,
      },
      async (testCase) => {
        const user = String(testCase.input.user ?? 'demo-owner')
        const text = String(testCase.input.text ?? '')
        const startedAt = new Date().toISOString()
        const start = Date.now()
        if (testCase.input.setup === 'archive_hello' && !archivedHello) {
          await json<{ id: string }>(`${base}/api/spaces/hello-delivery/archive`, 'POST', { reason: '准备危险删除回归' }, 'smoke')
          archivedHello = true
        }
        let beforeRev = ''
        if (testCase.input.postAction === 'approve_and_undo_workflow') {
          beforeRev = (await json<{ rev: string }>(`${base}/api/s/standard-delivery/workflows/meshonal-standard`, 'GET', undefined, user)).rev
        }
        const { detail, message } = await ask(base, text, user)
        const latestId = message.proposalIds?.at(-1)
        const latestProposal = latestId ? detail.proposals.find((item) => item.id === latestId) : undefined
        const postActionResult = await runPostAction(base, testCase.input.postAction as string | undefined, latestProposal, user, beforeRev)
        const lanesRows = (message.blocks ?? []).flatMap((b) => (b.type === 'lanes' ? b.rows : []))
        const trace = fromStewardMessage(message, {
          userText: text,
          userId: user,
          model,
          harness: 'native',
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: message.durationMs ?? (Date.now() - start),
          usage: message.usage,
          proposals: latestProposal ? [latestProposal] : undefined,
        })
        return {
          text: message.text,
          structured: {
            status: message.status,
            blocks: message.blocks ?? [],
            lanesRows,
            latestProposal,
            latestProposalJson: JSON.stringify(latestProposal ?? null),
            fullPayloadText: JSON.stringify([message.text, message.tools, message.blocks]),
            postActionResult,
          },
          trace,
        }
      },
      {
        repeats,
        targetLabel: `native/${model}`,
        outDir: outDir ? join(outDir, 'steward-live') : undefined,
      },
    )
    const comparison = baselinePath ? compareSuiteRuns(await loadSuiteRun(baselinePath), run) : undefined
    console.log(formatSuiteReport(run, comparison))
    if (run.summary.failedTrials > 0 || run.summary.insufficientTrials > 0 || comparison?.verdict === 'worse') {
      process.exitCode = 1
    }
  } finally {
    await server.close()
    if (!keep && !process.env.MESHONAL_STEWARD_EVAL_DIR) await rm(root, { recursive: true, force: true })
  }
}

await main()
