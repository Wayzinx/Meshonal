import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { initProject } from '../store/project.js'
import type { ChatRequest, ChatResponse, HarnessAdapter, HarnessRequest } from '../types.js'
import type { EngineDeps } from '../interfaces.js'
import { createSimpleTrace } from './trace.js'
import { ReplayRecorder, replayRedactor, type ReplayChatAdapter } from './replay-context.js'
import { promptLabSource, type LabSource } from './lab-source.js'
import { labOptions, prepareLab, replayInput, type LabPlan } from './lab-plan.js'
import { gradeLabOutput, labWorkflowHash, validateLabWorkflow, type LabWorkflow } from './lab-workflow.js'
import { executeLab, newLabReport } from './lab-runner.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(d => rm(d, { recursive: true, force: true }))) })

const node = (id: string, kind: LabWorkflow['nodes'][number]['kind'], value?: string) => ({ id, kind, x: 1, y: 1, value })
const edge = (source: string, target: string) => ({ source, target })
const flow: LabWorkflow = {
  nodes: [node('in', 'input'), node('run', 'agent'), node('field', 'extract', 'answer'), node('test', 'equals', '42'),
    { ...node('budget', 'tokens'), limit: 100, weight: 2 }, node('end', 'aggregate')],
  edges: [edge('in', 'run'), edge('run', 'field'), edge('field', 'test'), edge('test', 'end'), edge('run', 'budget'), edge('budget', 'end')],
}
const text = (content: string): ChatResponse => ({ message: { role: 'assistant', content }, stopReason: 'end', usage: { inputTokens: 20, outputTokens: 5 } })
const tool = (id: string, args = '{"path":"file","n":1}'): ChatResponse => ({
  message: { role: 'assistant', content: '', toolCalls: [{ id, name: 'read', arguments: args }] }, stopReason: 'tool_calls',
  usage: { inputTokens: 12, outputTokens: 8 },
})
function chatAdapter(id: string, chat: ReplayChatAdapter['chatForReplay']): ReplayChatAdapter {
  return { id, displayName: id, capabilities: { readOnly: true }, available: async () => ({ ok: true }), chatForReplay: chat,
    run: async () => { throw new Error('不应运行真实工具') } }
}

async function fixture(...agents: HarnessAdapter[]) {
  const dir = await mkdtemp(join(tmpdir(), 'lab-test-'))
  roots.push(dir)
  const deps: EngineDeps = { stores: await initProject(dir), knowledge: [], profiles: {}, harnesses: Object.fromEntries(agents.map(a => [a.id, a])) }
  const source = promptLabSource('问题')
  const plan: LabPlan = { origin: source.origin, fingerprint: source.fingerprint, stepId: source.context.steps[0]!.id, mode: 'continue', edits: [],
    agents: agents.map(({ id }) => ({ harness: id })), workflow: flow, repeats: 1 }
  return { source, deps, plan }
}

function attachTurns(source: LabSource, plan: LabPlan) {
  const recorder = new ReplayRecorder({ invocationId: 'alpha' })
  const req: ChatRequest = { model: 'orig', messages: [{ role: 'system', content: '规则' }, { role: 'user', content: '提问' }],
    tools: [{ name: 'read', description: 'read', parameters: {} }] }
  const first = recorder.begin(req, 'model')
  recorder.finish(first, tool('old').message)
  req.messages.push(tool('old').message, { role: 'tool', toolCallId: 'old', content: 'recorded result' })
  const second = recorder.begin(req, 'model')
  recorder.finish(second, text('future answer').message)
  source.context = recorder.context
  plan.stepId = first.id
}

it('上下文逐轮冻结、按内容去重，保留 JSON 结构，遮盖凭据', () => {
  const redact = replayRedactor(['example-header'])
  expect(JSON.parse(redact('{"password":"abcd123456","note":"example-header"}'))).toEqual({ password: '[REDACTED]', note: '[REDACTED]' })
  expect(redact('Cookie: a=123; b=456')).not.toContain('456')
  const rec = new ReplayRecorder()
  const input: ChatRequest = { model: 'test', messages: [{ role: 'user', content: 'Authorization: Bearer abcd_1234' }], tools: [] }
  const a = rec.begin(input, 'model')
  input.messages.push(text('回应').message)
  const b = rec.begin(input, 'model')
  expect(a.masked).toBe(true)
  expect(JSON.stringify(rec.context)).not.toContain('abcd_1234')
  expect(Object.keys(rec.context.parts)).toHaveLength(3)
  expect(a.tools).toBe(b.tools)
  expect(replayInput(rec.context, a).messages).toHaveLength(1)
})

it('工具定义无法序列化时只影响快照，模型仍恰好调用一次', async () => {
  const rec = new ReplayRecorder()
  const call = vi.fn(async () => text('原答复'))
  const reply = await rec.call({ model: 'x', messages: [{ role: 'user', content: 'hello' }],
    tools: [{ name: 'odd', parameters: { bad: BigInt(1) }, description: '' }] }, call)
  expect(reply.message.content).toBe('原答复')
  expect(call).toHaveBeenCalledOnce()
  expect(rec.context.steps[0]).toMatchObject({ incomplete: true, output: { content: '原答复' } })
  expect(() => replayInput(rec.context, rec.context.steps[0]!)).toThrow('输入不全')
})

it('已知的空间凭据不能进入角色预览、分支编辑、评分规则或实验记录', async () => {
  const fakeSecret = 'custom-key-from-provider'
  const { deps, source, plan } = await fixture(chatAdapter('native', async () => text(fakeSecret)))
  deps.stores.config.providers = { local: { protocol: 'openai-chat', baseURL: 'http://localhost', headers: { Authorization: 'Bearer ' + fakeSecret } } }
  deps.profiles.writer = { role: 'writer', title: '撰写者', description: '', instructions: '不要泄露 ' + fakeSecret,
    skills: [], writeScope: [], harness: { harness: 'native' } }
  expect(labOptions(deps).profiles[0]?.instructions).toBe('不要泄露 [REDACTED]')
  await expect(prepareLab(deps, source, { ...plan, instruction: fakeSecret })).rejects.toThrow('凭据')
  await expect(prepareLab(deps, source, { ...plan, workflow: { ...flow, nodes: flow.nodes.map(n => n.kind === 'equals' ? { ...n, value: fakeSecret } : n) } })).rejects.toThrow('凭据')
  const lab = await prepareLab(deps, source, plan)
  const report = await executeLab(deps, lab, newLabReport(lab), new AbortController().signal, async () => {})
  expect(report.trials[0]?.output).toBe('[REDACTED]')
  expect(JSON.stringify(report)).not.toContain(fakeSecret)
})

it('工作流按边提取字段，权重只改变分数，未配置断言不判通过', async () => {
  const validated = validateLabWorkflow(flow)
  const args = { trace: createSimpleTrace({ source: 'eval', name: 't' }), toolsVisible: true }
  expect(await gradeLabOutput(validated, { ...args, output: '{"answer":42}' })).toMatchObject({ outcome: 'pass', score: 100 })
  expect(await gradeLabOutput(validated, { ...args, output: 'bad' })).toMatchObject({ outcome: 'fail', score: 67 })
  const manual = validateLabWorkflow({ nodes: flow.nodes.filter(n => ['in', 'run', 'end'].includes(n.id)), edges: [edge('in', 'run'), edge('run', 'end')] })
  expect(await gradeLabOutput(manual, { ...args, output: 'x' })).toEqual({ outcome: 'insufficient', scope: 'manual', checks: [] })
  expect(labWorkflowHash(flow)).toEqual(labWorkflowHash({ ...flow, nodes: flow.nodes.map(n => ({ ...n, x: 400 })) }))
})

it('拒绝环路、无效分支、命令型断言和越界取值', () => {
  expect(() => validateLabWorkflow({ ...flow, edges: [...flow.edges, edge('end', 'run')] })).toThrow()
  expect(() => validateLabWorkflow({ ...flow, edges: flow.edges.slice(0, -1) })).toThrow()
  expect(() => validateLabWorkflow({ ...flow, nodes: [...flow.nodes, node('x', 'command' as never)] })).toThrow()
  expect(() => validateLabWorkflow({ ...flow, nodes: flow.nodes.map(n => n.id === 'field' ? { ...n, value: 'constructor.x' } : n) })).toThrow()
})

it('2×2 使用同一冻结输入、交替顺序、评分与独立调用，历史答案绝不回灌', async () => {
  const prompts: string[] = []
  const run = async (request: HarnessRequest, input: ChatRequest) => {
    expect(request).toMatchObject({ readOnly: true, tools: { writeScope: [], allowBash: false } })
    expect(request.sessionId).toBeUndefined()
    expect(JSON.stringify(input)).not.toContain('future answer')
    const last = input.messages.at(-1)!
    prompts.push(last.content)
    if (last.role !== 'tool') return tool('fresh', '{"n":1,"path":"file"}')
    expect(last.toolCallId).toBe('fresh')
    return text(JSON.stringify({ answer: input.messages[0]!.content.includes('补充') ? 42 : 0 }))
  }
  const { deps, source, plan } = await fixture(chatAdapter('one', run), chatAdapter('two', run))
  attachTurns(source, plan)
  const before = JSON.stringify(source)
  const prepared = await prepareLab(deps, source, { ...plan, repeats: 2, instruction: '补充' })
  const report = await executeLab(deps, prepared, newLabReport(prepared), new AbortController().signal, async () => {})
  expect(report.trials.map(t => t.error)).toEqual(Array(8).fill(undefined))
  expect(report.trials.map(t => t.variant)).toEqual(['A', 'A+', 'B', 'B+', 'B+', 'B', 'A+', 'A'])
  expect(report.trials.map(t => t.verdict?.score)).toEqual([67, 100, 67, 100, 100, 67, 100, 67])
  expect(report.trials.every(t => t.usage?.inputTokens === 32)).toBe(true)
  expect(report.variants[0]!.inputHash).toEqual(report.variants[2]!.inputHash)
  expect(report.variants[0]!.inputHash).not.toEqual(report.variants[1]!.inputHash)
  expect(new Set(report.trials.map(t => t.invocationId)).size).toBe(8)
  expect(prompts).toEqual(Array(8).fill(['提问', 'recorded result']).flat())
  expect(JSON.stringify(source)).toEqual(before)
})

it('编辑从指定中间轮开始，拒绝孤立回执、不可见模型、过期版本和凭据', async () => {
  const { deps, source, plan } = await fixture(chatAdapter('one', async () => text('new')))
  attachTurns(source, plan)
  plan.stepId = source.context.steps[1]!.id
  const lab = await prepareLab(deps, source, { ...plan, edits: [{ index: 3, content: '改过的资料' }] })
  expect(lab.requests.get('A+')!.messages.at(-1)).toMatchObject({ content: '改过的资料', toolCallId: 'old' })
  expect(lab.requests.get('A')!.messages.at(-1)!.content).toBe('recorded result')
  await expect(prepareLab(deps, source, { ...plan, edits: [{ index: 2, content: null }] })).rejects.toThrow('工具回执')
  await expect(prepareLab(deps, source, { ...plan, instruction: 'password=my-raw-secret' })).rejects.toThrow('凭据')
  await expect(prepareLab(deps, source, { ...plan, fingerprint: 'stale' })).rejects.toThrow('变化')
  await expect(prepareLab(deps, source, { ...plan, agents: [{ harness: 'one', model: '--arg' }] })).rejects.toThrow()
})

it('工具偏离即停止并保留分歧，单步模式只返回调用建议', async () => {
  const call = vi.fn(async () => tool('diff', '{"path":"else"}'))
  const { deps, source, plan } = await fixture(chatAdapter('one', call))
  attachTurns(source, plan)
  const lab = await prepareLab(deps, source, plan)
  const report = await executeLab(deps, lab, newLabReport(lab), new AbortController().signal, async () => {})
  expect(report.trials[0]).toMatchObject({ status: 'blocked', error: expect.stringContaining('回执') })
  expect(report.trials[0]!.verdict).toBeUndefined()
  expect(call).toHaveBeenCalledTimes(1)
  const single = await prepareLab(deps, source, { ...plan, mode: 'single' })
  const done = await executeLab(deps, single, newLabReport(single), new AbortController().signal, async () => {})
  expect(done.trials[0]).toMatchObject({ status: 'completed', output: expect.stringContaining('else') })
})


it('仅移除指定的工具定义，不影响原始分支，也不能伪造工具回执', async () => {
  const { deps, source, plan } = await fixture(chatAdapter('one', async () => tool('next')))
  attachTurns(source, plan)
  const lab = await prepareLab(deps, source, { ...plan, excludedTools: ['read'] })
  expect(lab.requests.get('A')!.tools).toHaveLength(1)
  expect(lab.requests.get('A+')!.tools).toBeUndefined()
  await expect(prepareLab(deps, source, { ...plan, excludedTools: ['unseen'] })).rejects.toThrow('已有的工具')
  const result = await executeLab(deps, lab, newLabReport(lab), new AbortController().signal, async () => {})
  expect(result.trials[1]).toMatchObject({ status: 'blocked', error: expect.stringContaining('未提供的工具') })
})

it('独立裁判匿名评分，拒绝自评与缺乏证据的评分', async () => {
  let valid = true
  const judge = vi.fn(async (_req: HarnessRequest, input: ChatRequest) => {
    const request = JSON.parse(input.messages[1]!.content)
    expect(request).toEqual({ criteria: '核对事实', task: ['问题'], answer: '答复' })
    return text(valid ? '{"score":85,"reason":"内容正确"}' : '{"score":100}')
  })
  const { deps, source, plan } = await fixture(chatAdapter('one', async () => text('答复')), chatAdapter('judge', judge))
  plan.workflow = {
    nodes: [node('start', 'input'), node('run', 'agent'), { ...node('judge', 'judge', '核对事实'), limit: 80 }, node('end', 'aggregate')],
    edges: [edge('start', 'run'), edge('run', 'judge'), edge('judge', 'end')],
  }
  plan.agents = [{ harness: 'one' }]
  await expect(prepareLab(deps, source, { ...plan, judge: { harness: 'one' } })).rejects.toThrow('独立')
  const lab = await prepareLab(deps, source, { ...plan, judge: { harness: 'judge' } })
  const execute = () => executeLab(deps, lab, newLabReport(lab), new AbortController().signal, async () => {})
  const first = await execute()
  expect(first.trials[0]!.verdict).toMatchObject({ score: 85, outcome: 'pass' })
  expect(first.trials[0]!.judgeInvocationId).toBeTruthy()
  valid = false
  const second = await execute()
  expect(second.trials[0]!.verdict).toMatchObject({ outcome: 'insufficient' })
  expect(second.trials[0]!.verdict?.score).toBeUndefined()
  expect(judge).toHaveBeenCalledTimes(2)
})

it('不透明外部执行器不凭空判定禁用工具符合要求，不能悄悄注入自定义 provider 或设备', async () => {
  const run = vi.fn(async (req: HarnessRequest) => {
    expect(req.provider).toBeUndefined()
    expect(req.sessionId).toBeUndefined()
    expect(req.readOnly).toBe(true)
    return { ok: true, finalText: '答复' }
  })
  const { deps, source, plan } = await fixture({ id: 'cli', displayName: 'cli', available: async () => ({ ok: true }), capabilities: { readOnly: true }, run })
  plan.workflow = {
    nodes: [node('start', 'input'), node('run', 'agent'), node('rule', 'forbid', 'write'), node('end', 'aggregate')],
    edges: [edge('start', 'run'), edge('run', 'rule'), edge('rule', 'end')],
  }
  const lab = await prepareLab(deps, source, { ...plan, agents: [{ harness: 'cli', provider: 'injected', target: { locality: 'remote' } } as never] })
  const result = await executeLab(deps, lab, newLabReport(lab), new AbortController().signal, async () => {})
  expect(result.trials[0]?.verdict).toMatchObject({ outcome: 'insufficient', scope: 'trajectory' })
  expect(result.plan.agents[0]).toEqual({ harness: 'cli' })
  expect(run).toHaveBeenCalledOnce()
})

