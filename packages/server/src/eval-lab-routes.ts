import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  executeLab, labOptions, messageLabSource, newLabReport, nodeLabSource, prepareLab, promptLabSource,
  labRedactor, sha256, StewardError, StewardStore, trialLabSource, validateLabWorkflow,
  type LabOrigin, type LabPlan, type LabReport, type LabSummary, type LabTemplate, type LabTrial, type LabWorkflow, type ReplayContext,
} from '@meshonal/core'
import type { EvalRuntimeResolver } from './eval-routes.js'
import type { M3Callbacks } from './m3-routes.js'
import type { Handler, RequestContext } from './routes.js'
import { actor, authorize, body, HttpError, safeId, text } from './http.js'

type Personal = { store: StewardStore; root: string; personal?: StewardStore }
const jobs = new Map<string, AbortController>()

function summary({ id, title, startedAt, endedAt, status, completed, total, error }: LabReport): LabSummary {
  return { id, title, startedAt, endedAt, status, completed, total, error }
}

function owner(ctx: RequestContext, options: M3Callbacks): Personal {
  const by = actor(ctx.request, ctx.stores)
  if (by.type !== 'human') throw new HttpError(403, '需要使用本人的身份访问回放实验')
  const personal = options.labPersonalStore?.(ctx.request, by.id)
  const store = personal ?? new StewardStore(join(ctx.stores.meshonalDir, 'runs', '.eval-lab', sha256(by.id)))
  return { store, root: 'eval-lab/' + sha256(ctx.stores.projectDir), personal }
}

function messagesStore(ctx: RequestContext, user: Personal, scope: unknown) {
  if (scope !== 'personal' && scope !== 'space') throw new HttpError(400, '请选择会话范围')
  const store = scope === 'space' ? new StewardStore(join(ctx.stores.meshonalDir, 'space-steward')) : user.personal
  if (!store) throw new HttpError(403, '当前身份与个人管家不一致，请先切换到相同账号')
  return store
}

function snapshotPath(user: Personal, report: LabReport, trial: LabTrial) {
  return user.root + '/snapshots/' + safeId(report.id) + '/' + sha256(trial.variant + '/' + trial.repeat) + '.json'
}

async function inspect(ctx: RequestContext, user: Personal, origin: LabOrigin) {
  if (origin?.kind === 'trial') {
    const report = await load(user, text(origin.reportId, '实验'))
    const trial = report.trials.find(t => t.variant === origin.variant && t.repeat === origin.repeat)
    if (!trial?.contextHash) throw new HttpError(404, '找不到该轮分支快照')
    const context = await user.store.read<ReplayContext>(snapshotPath(user, report, trial))
    if (!context) throw new HttpError(404, '分支快照不存在')
    return trialLabSource(report, trial, context)
  }
  if (origin?.kind === 'node') {
    return nodeLabSource(ctx.stores, { kind: 'node', runId: text(origin.runId, '运行'), nodeId: text(origin.nodeId, '节点') })
  }
  if (origin?.kind === 'message') {
    const store = messagesStore(ctx, user, origin.scope)
    return messageLabSource(store, { kind: 'message', scope: origin.scope, threadId: text(origin.threadId, '会话'), messageId: text(origin.messageId, '回复') })
  }
  if (origin?.kind === 'prompt') {
    const prompt = text(origin.prompt, '提问')
    if (labRedactor(ctx.stores)(prompt) !== prompt) throw new HttpError(400, '请先移除输入中的凭据')
    return promptLabSource(prompt)
  }
  throw new HttpError(400, '请选择运行节点、会话回复或自定义输入')
}

function activeKey(user: Personal, id: string) {
  return join(user.store.dir, user.root, id)
}

function checkStatus<T extends LabSummary>(user: Personal, row: T): T {
  if (row.status === 'running' && !jobs.has(activeKey(user, row.id))) {
    row.status = 'error'
    row.error = '实验进程已中断，已保留完成的结果。可以重新载入设置。'
    if ('trials' in row) for (const trial of (row as unknown as LabReport).trials) {
      if (trial.status === 'running') { trial.status = 'error'; trial.error = row.error }
    }
  }
  return row
}

async function load(user: Personal, id: string): Promise<LabReport> {
  const report = await user.store.read<LabReport>(user.root + '/reports/' + safeId(id) + '.json')
  if (!report || report.id !== id) throw new HttpError(404, '实验不存在或无权查看')
  return checkStatus(user, report)
}

async function persist(user: Personal, report: LabReport) {
  const file = '/' + report.id + '.json'
  await user.store.writeText(user.root + '/reports' + file, JSON.stringify(report))
  await user.store.write(user.root + '/summaries' + file, summary(report))
}

export function registerLabRoutes(register: (method: string, path: string, handler: Handler) => void,
  resolveRuntime: EvalRuntimeResolver, options: M3Callbacks, connections?: Set<() => void>) {
  const add = (method: string, path: string, handler: (ctx: RequestContext, user: Personal) => unknown) =>
    register(method, '/api/eval/lab' + path, async ctx => {
      ctx.response.setHeader('cache-control', 'private, no-store')
      authorize(ctx.request, ctx.stores, method === 'GET' ? 'viewer' : 'member', '访问回放实验')
      try { return await handler(ctx, owner(ctx, options)) }
      catch (error) {
        if (error instanceof HttpError) throw error
        if (error instanceof StewardError) throw new HttpError(error.status, error.message)
        const reason = labRedactor(ctx.stores)(error instanceof Error ? error.message : String(error))
        throw new HttpError(/不存在|不属于/.test(reason) ? 404 : /版本已变化|校验失败/.test(reason) ? 409 : 400, reason)
      }
    })
  add('GET', '/options', async ctx => labOptions(await resolveRuntime(ctx.stores)))
  add('GET', '/threads', async (ctx, user) => {
    const store = messagesStore(ctx, user, ctx.url.searchParams.get('scope'))
    const thread = ctx.url.searchParams.get('thread')
    const redact = labRedactor(ctx.stores)
    if (!thread) return (await store.threads('', null)).map(t => ({ id: t.id, title: redact(t.title), at: t.updatedAt }))
    return (await store.messages(thread)).filter(m => m.role === 'steward' && m.status !== 'streaming').reverse()
      .map(m => ({ id: m.id, at: m.at, title: redact(m.text || m.error || '查看工具回执').slice(0, 100) }))
  })
  add('POST', '/source', async (ctx, user) => inspect(ctx, user, (await body(ctx.request)).origin as LabOrigin))
  add('GET', '/templates', async (_, user) => (await user.store.list<LabTemplate>(user.root + '/templates'))
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt)).slice(0, 100))
  add('POST', '/templates', async (ctx, user) => {
    const data = await body(ctx.request)
    const name = text(data.name, '流程名称').trim()
    if (name.length > 80 || labRedactor(ctx.stores)(name) !== name) throw new HttpError(400, '流程名称请控制在 80 字以内并移除凭据')
    const value: LabTemplate = { id: randomUUID(), name, savedAt: new Date().toISOString(), workflow: validateLabWorkflow(data.workflow as LabWorkflow, labRedactor(ctx.stores)) }
    await user.store.write(user.root + '/templates/' + value.id + '.json', value)
    return value
  })
  add('GET', '/reports', async (_, user) => (await user.store.list<LabSummary>(user.root + '/summaries'))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 100).map(row => checkStatus(user, row)))
  add('GET', '/reports/:id', ({ params }, user) => load(user, params.id!))
  add('DELETE', '/reports/:id', async ({ params }, user) => {
    const report = await load(user, params.id!)
    if (jobs.has(activeKey(user, report.id))) throw new HttpError(409, '请先取消正在运行的实验')
    await user.store.deleteLabReport(user.root, report.id)
    return { deleted: true }
  })
  add('POST', '/reports/:id/cancel', async ({ params }, user) => {
    const report = await load(user, params.id!)
    jobs.get(activeKey(user, report.id))?.abort()
    return summary(report)
  })
  add('POST', '/reports', async (ctx, user) => {
    const raw = await body(ctx.request, false, 2 * 1024 * 1024) as unknown as LabPlan
    const source = await inspect(ctx, user, raw.origin)
    const deps = await resolveRuntime(ctx.stores)
    const lab = await prepareLab(deps, source, raw)
    const report = newLabReport(lab)
    const key = activeKey(user, report.id)
    const base = join(user.store.dir, user.root)
    if ([...jobs.keys()].some(path => path.startsWith(base))) throw new HttpError(409, '你在此空间已有进行中的实验，请等待结束或取消后再试')
    const ctrl = new AbortController()
    const cancel = () => ctrl.abort()
    jobs.set(key, ctrl)
    connections?.add(cancel)
    const end = () => { jobs.delete(key); connections?.delete(cancel) }
    try { await persist(user, report) } catch (e) { end(); throw e }
    const started = summary(report)
    void executeLab(deps, lab, report, ctrl.signal, data => persist(user, data),
      (trial, context) => user.store.writeText(snapshotPath(user, report, trial), JSON.stringify(context)))
      .catch(() => process.stderr.write('回放实验结果保存失败，请检查空间或个人目录的写入权限\n'))
      .finally(end)
    return started
  })
}
