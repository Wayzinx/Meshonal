import type { LeadPresence, RoomMessage, WorkflowConflict } from '@meshonal/core'
import { currentSpaceId, personalSteward } from '../lib/space'
import { actingUserHeader, currentPlatformIdentity } from '../lib/acting-user'
import { redirectToLogin } from './auth'
import { whileVisible } from '../lib/visible'
import { isNetworkError, reportConnection } from '../lib/connection'
import { createGoalHttp } from './client-goal'
import { createM4Http } from './client-m4'
import { createM5Http } from './client-m5'
import { createM6Http } from './client-m6'
import { createM8Http } from './client-m8'
import type { DeviceSetupApi } from './devices'
import { fetchStream } from './sse'
import { WorkflowConflictError, type DataSource, type EvalOutputSnapshot } from './source'

/** 调用方已带 reason（以后协议补上字段时）就用它，否则用按操作生成的说明。 */
const auditReason = (body: object, fallback: string): string => {
  const r = (body as { reason?: unknown }).reason
  return typeof r === 'string' && r.trim() ? r : fallback
}

import { ApiRequestError, readApiResponse } from './response'
export { ApiRequestError } from './response'

const enc = encodeURIComponent

/** 全局接口：管家、我的设备、空间列表与增删改、服务信息，不加 /s/:spaceId 前缀（docs/design/22、46）。 */
const GLOBAL_PATH = /^\/(steward|spaces|server|me\/devices)(\/|\?|$)/
/** 管家接口：按人存，用全局身份（lib/acting-user 的 stewardUser），不按空间取。 */
const STEWARD_PATH = /^\/steward(\/|\?|$)/
/** 我的设备（docs/design/46 §5）：和个人管家同一个身份，设备会话才对得上。 */
const ACCOUNT_DEVICES_PATH = /^\/me\/devices(\/|\?|$)/
const FEISHU_BINDING_PATH = '/space/feishu'
const DEVICE_LINK_PATH = '/space/devices/link'

export function qs(params: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** fetch 并报告连接状态：拿到响应算连着，网络失败算断开（顶栏显示"连接已断开"，恢复后外壳让页面重新取数）。 */
function trackedFetch(input: string, init: RequestInit): Promise<Response> {
  return fetch(input, init).then(
    (res) => {
      reportConnection(true)
      // 登录会话过期或被吊销（docs/design/44）：回登录页，登录后回到这里
      if (res.status === 401 && currentPlatformIdentity()?.account) redirectToLogin('expired')
      return res
    },
    (e: unknown) => {
      if (isNetworkError(e)) reportConnection(false)
      throw e
    },
  )
}

/** 基于 fetch 的类型化客户端，路由与 packages/core/src/api.ts 顶部的接口表一一对应。 */
export function createHttpSource(base = '/api', space?: string): DataSource {
  // 多空间：当前 URL 带 /s/:spaceId 时空间内接口加同样的前缀；全局接口（GLOBAL_PATH）不加。绑定了空间（forSpace）时用绑定的
  const scoped = (path: string) => {
    const sid = space ?? currentSpaceId()
    if (sharedSteward(path)) return `${base}${sid ? `/s/${enc(sid)}` : ''}/space${path}`
    return sid && !GLOBAL_PATH.test(path) ? `${base}/s/${enc(sid)}${path}` : base + path
  }
  // 交接回执可能在跳到需求页后才到达。它始终属于原来的个人会话。
  const sharedSteward = (path: string) => STEWARD_PATH.test(path) && (space !== undefined ||
    (!personalSteward(location.pathname) && !/^\/steward\/threads\/[^/]+\/handoffs$/.test(path)))
  const identity = (path: string) => actingUserHeader((STEWARD_PATH.test(path) && !sharedSteward(path)) || ACCOUNT_DEVICES_PATH.test(path), space)
  async function req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, requestId?: string): Promise<T> {
    // 服务端 validateWriteRequest 要求所有写请求都是 application/json（无 body 的 POST 会 415）：写方法没给 body 时发 {}
    const write = method !== 'GET' && method !== 'HEAD'
    const payload = body === undefined ? (write ? {} : undefined) : body
    const res = await trackedFetch(scoped(path), {
      method,
      headers: { ...identity(path), ...(requestId ? { 'Idempotency-Key': requestId } : {}), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal,
      ...(path === DEVICE_LINK_PATH || /^\/space\/devices\/personal\/[^/]+\/code$/.test(path) || (method === 'POST' && ACCOUNT_DEVICES_PATH.test(path)) ? { cache: 'no-store' } as const : {}),
    })
    let data: unknown
    try {
      data = await readApiResponse(res, method, path)
    } catch (e) {
      if (path !== FEISHU_BINDING_PATH && e instanceof ApiRequestError && e.status === 409 && (e.body as WorkflowConflict | undefined)?.error === 'conflict') throw new WorkflowConflictError(e.body as WorkflowConflict)
      throw e
    }
    return data as T
  }
  // 同一地址正在请求时直接共用：运行页一打开，十来个组件各自要 /project、运行详情，重复请求会在服务端排队
  const inflight = new Map<string, Promise<unknown>>()
  const get = <T,>(path: string): Promise<T> => {
    const key = JSON.stringify([scoped(path), identity(path)['x-meshonal-user']])
    const pending = inflight.get(key)
    if (pending) return pending as Promise<T>
    const request = req<T>('GET', path).finally(() => inflight.delete(key))
    inflight.set(key, request)
    return request
  }

  const deviceSetup = (base: string): DeviceSetupApi => {
    const agent = (nodeId: string, harness: string) => `${base}/${enc(nodeId)}/agents/${enc(harness)}`
    return {
      installDeviceAgent: (nodeId, harness, reason, signal) => req('POST', `${agent(nodeId, harness)}/install`, { reason }, signal),
      setDeviceAgentKey: (nodeId, harness, env, value, reason, signal) => req(
        value === null ? 'DELETE' : 'PUT', `${agent(nodeId, harness)}/keys/${enc(env)}`, value === null ? { reason } : { value, reason }, signal,
      ),
      loginDeviceAgent: (nodeId, harness, reason, signal) => req('POST', `${agent(nodeId, harness)}/login`, { reason }, signal),
      probeDeviceAgent: (nodeId, harness, options, signal) => req('POST', `${agent(nodeId, harness)}/probe`, options ?? {}, signal),
      deviceSetupTask: (nodeId, taskId, signal) => req('GET', `${base}/${enc(nodeId)}/setup-tasks/${enc(taskId)}`, undefined, signal),
    }
  }

  const bound = new Map<string, DataSource>()
  return {
    mock: false,
    forSpace: (id) => bound.get(id) ?? bound.set(id, createHttpSource(base, id)).get(id)!,
    project: () => get('/project'),
    me: () => get('/me'),
    requirements: () => get('/requirements'),
    requirement: (id) => get(`/requirements/${enc(id)}`),
    requirementRuns: (id) => get(`/requirements/${enc(id)}/runs`),
    artifacts: (id) => get(`/requirements/${enc(id)}/artifacts`),
    artifact: (id, path, version) => get(`/requirements/${enc(id)}/artifact${qs({ path, version })}`),
    editArtifact: (id, path, body) => req('PUT', `/requirements/${enc(id)}/artifact${qs({ path })}`, body),
    setArtifactFinal: (id, path, body) => req('PUT', `/requirements/${enc(id)}/artifact/final${qs({ path })}`, body),
    artifactDiff: (id, path, from, to) => get(`/requirements/${enc(id)}/artifacts/diff${qs({ path, from, to })}`),
    comments: (id, path) => get(`/requirements/${enc(id)}/comments${qs({ path })}`),
    addComment: (id, body) => req('POST', `/requirements/${enc(id)}/comments`, body),
    submitAnnotationBatch: (id, body) => req('POST', `/requirements/${enc(id)}/annotations/batch`, body),
    trace: (id) => get(`/requirements/${enc(id)}/trace`),
    metrics: (id) => get(`/requirements/${enc(id)}/metrics`),
    runs: (requirement) => get(`/runs${qs({ requirement })}`),
    run: (runId) => get(`/runs/${enc(runId)}`),
    events: (runId, opts = {}) => get(`/runs/${enc(runId)}/events${qs({ after: opts.after, node: opts.node, types: opts.types?.join(','), last: opts.last })}`),
    node: (runId, nodeId) => get(`/runs/${enc(runId)}/nodes/${enc(nodeId)}`),
    audit: (runId) => get(`/runs/${enc(runId)}/audit`),
    attention: (pending) => get(`/attention${qs({ pending: pending ? 1 : undefined })}`),
    answer: (requestId, body) => req('POST', `/attention/${enc(requestId)}`, body),
    harnesses: () => get('/harnesses'),
    models: () => get('/models'),
    subscribe: (runId, onEvent) => stream(scoped(`/runs/${enc(runId)}/stream?from=tail`), onEvent),
    spaces: (opts) => get(`/spaces${qs({ archived: opts?.archived ? 1 : undefined })}`),
    space: () => get('/space'),
    feishuBinding: () => get(FEISHU_BINDING_PATH),
    setFeishuBinding: (update) => req('PUT', FEISHU_BINDING_PATH, update.chatId === null
      ? { chatId: null, baseRevision: update.baseRevision }
      : { chatId: update.chatId, members: update.members.map(({ openId, memberId }) => ({ openId, memberId })), baseRevision: update.baseRevision }),
    team: (signal) => req('GET', '/space/team', undefined, signal),
    postTeamMessage: (body, signal) => req('POST', '/space/team/messages', body, signal),
    devices: (signal) => req('GET', '/space/devices', undefined, signal),
    approvePersonalDevice: nodeId => req('POST', `/space/devices/personal/${enc(nodeId)}/approve`),
    personalDeviceCode: nodeId => req('POST', `/space/devices/personal/${enc(nodeId)}/code`),
    startPersonalDeviceJob: (nodeId, body) => req('POST', `/space/devices/personal/${enc(nodeId)}/jobs`, body),
    personalDeviceJobs: () => get('/space/devices/personal/jobs'),
    revokePersonalDevice: nodeId => req('DELETE', `/space/devices/personal/${enc(nodeId)}`),
    myDevices: () => get('/me/devices'),
    myDeviceHost: () => get('/me/devices/host'),
    browseMyDeviceDirectory: (id, path) => req('POST', `/me/devices/${enc(id)}/directories/browse`, { path }),
    addMyDeviceDirectory: (id, body) => req('POST', `/me/devices/${enc(id)}/directories`, body),
    createMyDevice: body => req('POST', '/me/devices', body),
    createMyLocalDevice: body => req('POST', '/me/devices/local', body ?? {}),
    createMySshDevice: body => req('POST', '/me/devices/ssh', body),
    pairMyDevice: id => req('POST', `/me/devices/${enc(id)}/pair`),
    reconnectMyDevice: id => req('POST', `/me/devices/${enc(id)}/reconnect`, {}),
    renameMyDevice: (id, body) => req('PATCH', `/me/devices/${enc(id)}`, body),
    updateMyDevice: (id, body) => req('PATCH', `/me/devices/${enc(id)}`, body),
    removeMyDevice: id => req<void>('DELETE', `/me/devices/${enc(id)}`),
    lendMyDevice: (id, spaceId, body) => req('PUT', `/me/devices/${enc(id)}/grants/${enc(spaceId)}`, body),
    takeBackMyDevice: (id, spaceId) => req('DELETE', `/me/devices/${enc(id)}/grants/${enc(spaceId)}`),
    myDeviceSetup: deviceSetup('/me/devices'),
    removeLentDevice: async (nodeId, signal) => { await req('DELETE', `/space/devices/lent/${enc(nodeId)}`, undefined, signal) },
    createDeviceLink: (body, signal) => req('POST', DEVICE_LINK_PATH, body, signal),
    createSshDevice: (body, signal) => req('POST', '/space/devices/ssh', body, signal),
    reconnectDevice: (nodeId, signal) => req('POST', `/space/devices/${enc(nodeId)}/reconnect`, {}, signal),
    updateDevice: (nodeId, signal) => req('POST', `/space/devices/${enc(nodeId)}/update`, {}, signal),
    updateAllDevices: (signal) => req('POST', '/space/devices/update-all', {}, signal),
    ...deviceSetup('/space/devices'),
    runtimeQuota: (sync, signal) => req('GET', `/space/runtime/quota${sync ? '?sync=1' : ''}`, undefined, signal),
    refreshRuntimeQuota: (signal) => req('POST', '/space/runtime/quota/refresh', {}, signal),
    revokeDevice: async (nodeId, signal) => { await req('DELETE', `/space/devices/${enc(nodeId)}`, undefined, signal) },
    // 服务端成员接口接受数组 + x-meshonal-reason 头，或 { members, reason }；用 body 形式，避免非 ASCII 原因放进请求头
    setMembers: (members, reason) => req('PUT', '/space/members', { members, reason }),
    addRepo: (repo, reason) => req('POST', '/space/repos', { ...repo, reason }),
    updateRepo: (repoId, patch, reason) => req('PATCH', `/space/repos/${enc(repoId)}`, { ...patch, reason }),
    syncRepo: (repoId, reason) => req('POST', `/space/repos/${enc(repoId)}/sync`, { reason }),
    spaceFile: (kind, name) => get(`/space/files${qs({ kind, name })}`),
    saveSpaceFile: (kind, name, body) => req('PUT', `/space/files${qs({ kind, name })}`, body),
    room: (id) => get(`/requirements/${enc(id)}/room`),
    addRoomMembers: (id, members) => req('POST', `/requirements/${enc(id)}/room/members`, members),
    chat: (id, opts = {}) => get(`/requirements/${enc(id)}/chat${qs({ after: opts.after, limit: opts.limit })}`),
    postChat: (id, body) => req('POST', `/requirements/${enc(id)}/chat`, body),
    subscribeChat: (id, onMessage, onLead) => fetchStream<RoomMessage | LeadPresence>(
      scoped(`/requirements/${enc(id)}/chat/stream`),
      event => { if ('seq' in event) onMessage(event); else onLead?.(event) },
      () => actingUserHeader(false, space),
    ),
    requirementReviews: (id) => get(`/requirements/${enc(id)}/reviews`),
    disposeReview: (runId, nodeId, body) => req('POST', `/runs/${enc(runId)}/nodes/${enc(nodeId)}/dispositions`, body),
    routePreview: (id, body) => req('POST', `/requirements/${enc(id)}/route`, body),
    commands: () => get('/commands'),
    runCommand: (id, body) => req('POST', `/commands/${enc(id)}`, body),
    lessons: (status) => get(`/lessons${qs({ status })}`),
    updateLesson: (id, body) => req('PATCH', `/lessons/${enc(id)}`, body),
    scorecards: (by, workflow) => get(`/eval/scorecards${qs({ by, workflow })}`),
    evalCases: (target, opts) => get(`/eval/cases${qs({ target, retired: opts?.retired ? '1' : undefined })}`),
    // 评测 / 缺陷的写操作在服务端走写命令（eval.* / defect.*），注册表要求非空 reason，但 api.ts 的请求体没有这个字段：
    // 先由客户端按操作内容生成审计原因（见交付说明的协议变更请求），协议补上后改成界面收集。
    collectEvalCases: (body) => req('POST', '/eval/cases/collect', { ...body, reason: auditReason(body, '从历史与缺陷收集评测用例') }),
    evalRuns: () => get('/eval/runs'),
    evalRun: (id) => get(`/eval/runs/${enc(id)}`),
    startEvalRun: (body) => req('POST', '/eval/runs', { ...body, reason: auditReason(body, `回放评测：${body.variants.map((v) => v.label).join(' / ')}`) }),
    evalOutput: (runId, caseId, variant) =>
      get<EvalOutputSnapshot>(`/eval/runs/${enc(runId)}/output${qs({ case: caseId, variant })}`).catch((e: unknown) => {
        if (e instanceof ApiRequestError && e.status === 404) return { runId, caseId, variant, files: [] }
        throw e
      }),
    defects: (id) => get(`/requirements/${enc(id)}/defects`),
    reportDefect: (id, body) => req('POST', `/requirements/${enc(id)}/defects`, { ...body, reason: auditReason(body, `录入逃逸缺陷：${body.title}`) }),
    attributeDefect: (id, defectId) => req('POST', `/requirements/${enc(id)}/defects/${enc(defectId)}/attribute`, { reason: `发起缺陷 ${defectId} 的归因` }),
    confirmDefect: (id, defectId, body) =>
      req('POST', `/requirements/${enc(id)}/defects/${enc(defectId)}/confirm`, { ...body, reason: auditReason(body, body.note?.trim() || `确认缺陷 ${defectId} 的归因${body.attribution ? '（含人工修改）' : ''}`) }),
    labOptions: () => get('/eval/lab/options'),
    labThreads: (scope, thread) => get('/eval/lab/threads' + qs({ scope, thread })),
    labSource: (origin) => req('POST', '/eval/lab/source', { origin }),
    labTemplates: () => get('/eval/lab/templates'),
    saveLabTemplate: (name, workflow) => req('POST', '/eval/lab/templates', { name, workflow }),
    labReports: () => get('/eval/lab/reports'),
    labReport: (id) => get('/eval/lab/reports/' + enc(id)),
    startLab: (plan) => req('POST', '/eval/lab/reports', plan),
    cancelLab: (id) => req('POST', '/eval/lab/reports/' + enc(id) + '/cancel'),
    deleteLab: (id) => req('DELETE', '/eval/lab/reports/' + enc(id)),
    evalSuites: () => get('/eval/suites'),
    createEvalSuite: (body) => req('POST', '/eval/suites', body),
    evalSuiteCases: (suiteId) => get(`/eval/suites/${enc(suiteId)}/cases`),
    saveEvalSuiteCases: (suiteId, cases) => req('PUT', `/eval/suites/${enc(suiteId)}/cases`, { cases }),
    updateEvalSuiteBindings: (suiteId, bindings) => req('PUT', `/eval/suites/${enc(suiteId)}/bindings`, { bindings }),
    evalSuiteRun: (suiteId, runId) => get(`/eval/suites/${enc(suiteId)}/runs/${enc(runId)}`),
    startEvalSuiteJob: (suiteId, body = {}) => req('POST', `/eval/suites/${enc(suiteId)}/run`, body),
    evalSuiteJobs: (suiteId) => get(`/eval/suites/jobs${qs({ suiteId })}`),
    evalSuiteJob: (jobId) => get(`/eval/suites/jobs/${enc(jobId)}`),
    compareEvalSuites: (body) => req('POST', '/eval/suites/compare', body),
    exportTraceToSuiteCase: (body) => req('POST', '/eval/traces/export-case', body),
    calibrateEvalJudge: (body) => req('POST', '/eval/calibrate', body),
    evalAnnotations: (opts = {}) => get(`/eval/annotations${qs({ status: opts.status, suiteId: opts.suiteId })}`),
    sampleEvalAnnotations: (body) => req('POST', '/eval/annotations/sample', body),
    labelEvalAnnotation: (id, body) => req('PATCH', `/eval/annotations/${enc(id)}`, body),
    deleteEvalAnnotation: (id) => req('DELETE', `/eval/annotations/${enc(id)}`),
    calibrateEvalAnnotations: (body = {}) => req('POST', '/eval/annotations/calibrate', body),
    evalChangeEvents: () => get('/eval/change-events'),
    triggerEvalChangeEvent: (eventId, suiteId) => req('POST', `/eval/change-events/${enc(eventId)}/run`, suiteId ? { suiteId } : {}),
    workflows: () => get('/workflows'),
    workflow: (id) => get(`/workflows/${enc(id)}`),
    editWorkflow: (id, body) => req('PATCH', `/workflows/${enc(id)}`, body),
    replaceWorkflowSource: (id, body) => req('PUT', `/workflows/${enc(id)}/source`, body),
    saveWorkflowLayout: (id, layout) => req('PUT', `/workflows/${enc(id)}/layout`, layout),
    workflowRevisions: (id) => get(`/workflows/${enc(id)}/revisions`),
    workflowRevision: (id, rev) => get(`/workflows/${enc(id)}/revisions/${enc(rev)}`),
    rollbackWorkflow: (id, body) => req('POST', `/workflows/${enc(id)}/rollback`, body),
    subscribeWorkflow: (id, onChange) => stream(scoped(`/workflows/${enc(id)}/stream`), onChange),
    ...createM4Http({ req, get, url: scoped, stream, stewardStream: (url, on) => fetchStream(url, on, () => actingUserHeader(!url.includes('/space/steward/'), space)) }),
    ...createM5Http({
      req,
      get,
      url: scoped,
      userHeader: () => actingUserHeader(false, space),
      subscribe: (path, on) => fetchStream(scoped(path), on, () => actingUserHeader(false, space)),
    }),
    ...createM6Http({ req, get }),
    ...createM8Http({ req, get }),
    ...createGoalHttp(req),
  }
}

/**
 * SSE：默认事件（无 event: 行）交给 on；named 里的具名事件（如群聊的 `event: lead`）分别处理。
 * 后台标签页隐藏够久会断开（lib/visible），回来时带 after=最后收到的事件 id 重连，运行和群聊的流据此补上中间的事件。
 */
export function stream<T>(url: string, on: (v: T) => void, named?: Record<string, (data: unknown) => void>): () => void {
  let last = ''
  return whileVisible(() => {
    const es = new EventSource(last ? `${url}${url.includes('?') ? '&' : '?'}after=${encodeURIComponent(last)}` : url)
    es.onopen = () => reportConnection(true)
    es.onerror = () => reportConnection(false)
    const parse = (m: MessageEvent, fn: (v: never) => void) => {
      if (m.lastEventId) last = m.lastEventId
      try {
        fn(JSON.parse(m.data as string) as never)
      } catch {
        // 非 JSON 的保活行忽略
      }
    }
    es.onmessage = (m) => parse(m, on)
    for (const [name, fn] of Object.entries(named ?? {})) es.addEventListener(name, (m) => parse(m as MessageEvent, fn))
    return () => es.close()
  })
}

/**
 * 真实 API 是否可达（单次，timeoutMs 超时）。服务端回了 4xx 的 JSON 错误（例如还没有空间）也算连上了：页面自己报具体原因；
 * 网络错误、超时、5xx、不是 meshonal 的响应才算没连上。
 */
export async function probeApi(base = '/api', timeoutMs = 1500): Promise<boolean> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${base}/project`, { signal: ctrl.signal })
    if (res.status >= 500) return false
    const body = (await res.json()) as { requirements?: unknown; error?: unknown }
    return res.ok ? Array.isArray(body.requirements) : typeof body.error === 'string'
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export interface ConnectOptions {
  base?: string
  /** 总共愿意等多久才算连不上，默认 12 秒。 */
  budgetMs?: number
  /** 第 n 次重试之前回调（启动页显示"正在重试"）。 */
  onRetry?: (attempt: number) => void
  probe?: (base: string, timeoutMs: number) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * 连真实 API：serve 忙时 /project 可能要好几秒，单次超时逐次放宽（1.5s、3s、6s，最多 10s），失败之间指数退避（0.5s 起，最多 4s），
 * 总时长用满 budgetMs 仍不行才返回 false，由调用方显示"连不上 meshonal serve"，绝不静默换成演示数据。
 */
export async function connectApi(opts: ConnectOptions = {}): Promise<boolean> {
  const { base = '/api', budgetMs = 12_000, probe = probeApi, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now = Date.now } = opts
  const start = now()
  for (let attempt = 0; ; attempt++) {
    const left = budgetMs - (now() - start)
    if (left <= 0) return false
    if (await probe(base, Math.min(1500 * 2 ** attempt, 10_000, left))) return true
    const remaining = budgetMs - (now() - start)
    if (remaining <= 0) return false
    const wait = Math.min(500 * 2 ** attempt, 4000, remaining)
    opts.onRetry?.(attempt + 1)
    await sleep(wait)
  }
}
