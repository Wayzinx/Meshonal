import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { human, script } from '../dsl.js'
import { createEngine } from '../engine/index.js'
import { validateDag } from '../engine/graph.js'
import { enrichAttentionItems } from '../insights/attention.js'
import { initProject } from '../store/project.js'
import type { HumanNodeDef, HumanResumeWhen, WorkflowDefinition } from '../types.js'
import { checkResumeConditions } from './resume-when.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

const wait = (resumeWhen: HumanResumeWhen, form: HumanNodeDef['form'] = 'choice') =>
  human({ id: 'wait', title: '等修复', ask: '修好后重新测试', form, choices: form === 'choice' ? ['已修复，重新测试', '带缺陷准出'] : undefined, resumeWhen })
async function setup(node: HumanNodeDef) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-resume-when-')); roots.push(root)
  const stores = await initProject(root)
  const requirementId = (await stores.workspaces.createRequirement({ title: '等外部事件' })).id
  const workflow: WorkflowDefinition = { id: 'w', title: 'w', version: '1', stages: [], nodes: [
    node, script({ id: 'next', title: '下游', needs: ['wait'], run: async (ctx) => ({ data: ctx.resultOf('wait') }) }),
  ] }
  const engine = createEngine({ stores, harnesses: {}, profiles: {}, knowledge: [] })
  const state = await engine.start({ workflow, requirementId })
  const item = (await stores.attention.list({ pending: true }))[0]!
  const at = (minutes: number) => new Date(Date.parse(item.createdAt) + minutes * 60_000)
  return { root, stores, state, item, engine, workflow, at }
}
/** 前几次退出码 1，之后 0；每次执行都记一笔。 */
const counting = (unmet: number) => `echo x >> runs.txt; n=$(wc -l < runs.txt); if [ $n -gt ${unmet} ]; then echo "缺陷全部关闭"; exit 0; fi; echo "还有 $((${unmet} + 1 - n)) 个缺陷没关"; exit 1`
const runs = async (root: string) => (await readFile(join(root, 'runs.txt'), 'utf8')).trim().split('\n').length

it('按间隔检查，没满足时留下进度；满足后替人选中选项、署名为系统，续跑后下游拿得到检查输出', async () => {
  const f = await setup(wait({ run: counting(1), every: '10m', answer: '已修复，重新测试' }))
  expect(await checkResumeConditions(f.stores, { now: f.at(1) })).toEqual([])
  expect((await enrichAttentionItems(f.stores, await f.stores.attention.list({ pending: true })))[0]?.resumeCheck).toEqual({ at: f.at(1).toISOString(), message: '还有 1 个缺陷没关' })
  // 没到间隔不重复跑
  expect(await checkResumeConditions(f.stores, { now: f.at(5) })).toEqual([])
  expect(await runs(f.root)).toBe(1)
  const [met] = await checkResumeConditions(f.stores, { now: f.at(11) })
  expect(met).toMatchObject({ requestId: f.item.requestId, decision: 'choice', answer: '已修复，重新测试', note: '缺陷全部关闭', answeredBy: { type: 'system', id: 'resume-when' } })
  expect(JSON.parse(await readFile(join(f.stores.meshonalDir, 'attention-checks.json'), 'utf8'))).toEqual({})
  const done = await f.engine.resume(f.state.runId, f.workflow)
  expect(done.status).toBe('succeeded')
  expect(done.nodes.next?.result).toMatchObject({ answer: '已修复，重新测试', note: '缺陷全部关闭' })
  const answered = (await f.stores.events.read(f.state.runId, { types: ['human.answered'] }))
  expect(answered).toHaveLength(1)
  expect(answered[0]?.actor).toEqual({ type: 'system', id: 'resume-when' })
  expect(await checkResumeConditions(f.stores, { now: f.at(60) })).toEqual([])
  expect(await runs(f.root)).toBe(2)
})

it.each([
  ['脚本抛错', 'echo 连不上缺陷系统 >&2; exit 3', '连不上缺陷系统'],
  ['命令不存在', 'no-such-command-here', expect.stringContaining('no-such-command-here')],
])('检查本身出错只提示，不作答：%s', async (_name, run, message) => {
  const f = await setup(wait({ run, answer: '已修复，重新测试' }))
  expect(await checkResumeConditions(f.stores)).toEqual([])
  expect((await enrichAttentionItems(f.stores, await f.stores.attention.list({ pending: true })))[0]?.resumeCheck).toEqual({ at: expect.any(String), error: true, message })
})

it('环境变量和脚本节点一致；文本待办把检查输出接在答案后面', async () => {
  const f = await setup(wait({ run: 'echo "$MESHONAL_REQ/$MESHONAL_NODE/$(basename "$MESHONAL_WORKSPACE")/$MESHONAL_RUN_ID"', answer: '部署完成' }, 'answer'))
  const [met] = await checkResumeConditions(f.stores)
  expect(met?.answer).toBe(`部署完成：${f.item.requirementId}/wait/${f.item.requirementId}/${f.state.runId}`)
  expect(met?.decision).toBeUndefined()
})

it('人先答了以人的为准；同时来两次检查只跑一遍；运行不在等这个节点时不查', async () => {
  const f = await setup(wait({ run: 'while [ ! -f go ]; do sleep 0.05; done; echo x >> runs.txt', answer: '已修复，重新测试' }))
  const both = [checkResumeConditions(f.stores), checkResumeConditions(f.stores)]
  await f.stores.attention.answer(f.item.requestId, { decision: 'choice', answer: '带缺陷准出', by: { type: 'human', id: 'owner' } })
  await writeFile(join(f.root, 'go'), '')
  expect((await Promise.all(both)).flat()).toEqual([])
  expect(await runs(f.root)).toBe(1)
  expect((await f.stores.attention.list())[0]).toMatchObject({ answer: '带缺陷准出', answeredBy: { type: 'human', id: 'owner' } })

  const g = await setup(wait({ run: 'echo x >> runs.txt', answer: '已修复，重新测试' }))
  const state = (await g.stores.runs.get(g.state.runId))!
  state.status = 'failed'
  await g.stores.runs.save(state)
  expect(await checkResumeConditions(g.stores)).toEqual([])
  await expect(readFile(join(g.root, 'runs.txt'))).rejects.toThrow()
})

it('作答后没来得及续跑：下一次检查再交出来，续上以后不再交；同一节点又开始新一轮等待时不拿旧答案续跑', async () => {
  const f = await setup(wait({ run: 'echo x >> runs.txt', answer: '已修复，重新测试' }))
  const [met] = await checkResumeConditions(f.stores)
  expect(await checkResumeConditions(f.stores)).toEqual([met])
  expect(await runs(f.root)).toBe(1)
  const { requestId: _, createdAt: __, answeredAt: ___, answeredBy: ____, ...again } = met!
  await f.stores.attention.create({ ...again, requestId: 'second-round', resumeWhen: { run: 'exit 1', answer: '已修复，重新测试' } })
  expect(await checkResumeConditions(f.stores)).toEqual([])
  await f.engine.resume(f.state.runId, f.workflow)
  expect(await checkResumeConditions(f.stores)).toEqual([])
})

it('一个待办作答失败只记在它自己名下，同一批的其他待办照常作答', async () => {
  const f = await setup(wait({ run: 'true', answer: '已修复，重新测试' }))
  const { requestId: _, createdAt: __, ...copy } = f.item
  await f.stores.attention.create({ ...copy, requestId: 'broken' })
  const answer = f.stores.attention.answer.bind(f.stores.attention)
  vi.spyOn(f.stores.attention, 'answer').mockImplementation((id, input) => id === 'broken' ? Promise.reject(new Error('写不进去')) : answer(id, input))
  expect((await checkResumeConditions(f.stores)).map((item) => item.requestId)).toEqual([f.item.requestId])
  expect(JSON.parse(await readFile(join(f.stores.meshonalDir, 'attention-checks.json'), 'utf8')))
    .toEqual({ broken: { at: expect.any(String), error: true, message: '写不进去' } })
})

it('Hub 关闭时中止检查：已经作答、还没续跑的，下次检查补上', async () => {
  const f = await setup(wait({ run: 'if [ "$MESHONAL_RUN_ID" = "$(cat slow)" ]; then sleep 30; fi', answer: '已修复，重新测试' }))
  const slow = await f.engine.start({ workflow: f.workflow, requirementId: f.item.requirementId })
  await writeFile(join(f.root, 'slow'), slow.runId)
  const stopping = new AbortController()
  const round = checkResumeConditions(f.stores, { signal: stopping.signal })
  await vi.waitFor(async () => expect((await f.stores.attention.list()).find((item) => item.requestId === f.item.requestId)?.answeredAt).toBeDefined())
  stopping.abort()
  await expect(round).rejects.toThrow()
  await writeFile(join(f.root, 'slow'), '')
  expect((await checkResumeConditions(f.stores)).map((item) => item.runId)).toEqual([f.state.runId, slow.runId])
})

it.each<[string, HumanNodeDef, string]>([
  ['审批', wait({ run: 'true', answer: 'approve' }, 'approve'), '脚本不能代人签字'],
  ['答案不在选项里', wait({ run: 'true', answer: '修好了' }), '必须是其中一个选项'],
  ['空命令', wait({ run: ' ', answer: '带缺陷准出' }), 'run 不能为空'],
  ['间隔太短', wait({ run: 'true', every: '0.5m', answer: '带缺陷准出' }), '最短 1m'],
  ['间隔写错', wait({ run: 'true', every: '10 分钟', answer: '带缺陷准出' }), '时限无效'],
])('写错的条件在启动前就报错：%s', (_name, node, message) => {
  expect(() => validateDag([node])).toThrow(message)
})
