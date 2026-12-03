import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { HarnessEvent } from '@meshonal/core'
import { createCodexHarness } from './codex.js'
import { describeCodexSessions, readCodexSessions } from './codex-subagents.js'
import { runProcess } from './process.js'

vi.mock('./process.js', async importOriginal => ({
  ...await importOriginal<typeof import('./process.js')>(), runProcess: vi.fn(),
}))

const homes: string[] = []
afterEach(async () => { await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))) })

// 按 Codex 0.159 本机会话记录的结构构造的合成样例（session_meta + token_count），不含真实内容。
const tokens = (last: number, total: { input: number; cached: number; output: number }) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
  model_context_window: 475000, last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 1 },
  total_token_usage: { input_tokens: total.input, cached_input_tokens: total.cached, output_tokens: total.output } } } })
function rollout(id: string, at: number, parent?: { id: string; path: string; depth: number }, usage: string[] = []): string {
  const meta = { id, session_id: parent?.id ?? id, timestamp: new Date(at).toISOString(), thread_source: parent ? 'subagent' : 'user',
    ...(parent ? { parent_thread_id: parent.id, forked_from_id: parent.id, agent_path: parent.path,
      source: { subagent: { thread_spawn: { parent_thread_id: parent.id, depth: parent.depth, agent_path: parent.path } } } } : { source: 'exec' }) }
  return [JSON.stringify({ type: 'session_meta', payload: meta }), ...usage].join('\n') + '\n'
}
async function home(since: number) {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-codex-home-')); homes.push(root)
  const date = new Date(since)
  const dir = join(root, 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'))
  await mkdir(dir, { recursive: true })
  const put = (id: string, content: string) => writeFile(join(dir, `rollout-x-${id}.jsonl`), content)
  await put('thread-1', rollout('thread-1', since, undefined, [tokens(96_000, { input: 96_000, cached: 0, output: 5 }), tokens(211_000, { input: 307_000, cached: 200_000, output: 30 })]))
  await put('sub-a', rollout('sub-a', since + 30_000, { id: 'thread-1', path: '/root/evidence', depth: 1 }, [tokens(120_000, { input: 120_000, cached: 0, output: 3 }), tokens(146_000, { input: 266_000, cached: 240_000, output: 9 })]))
  // 子 agent 再分出的子 agent 也要算到这个节点上。
  await put('sub-b', rollout('sub-b', since + 60_000, { id: 'sub-a', path: '/root/evidence/probe', depth: 2 }, [tokens(50_000, { input: 50_000, cached: 10_000, output: 2 })]))
  // 同一会话上一轮（resume 之前）分出的子 agent：上一轮已经入过账。
  await put('sub-old', rollout('sub-old', since - 600_000, { id: 'thread-1', path: '/root/earlier', depth: 1 }, [tokens(70_000, { input: 70_000, cached: 0, output: 1 })]))
  // 使用者同时开着的其它 Codex 会话与本节点无关。
  await put('other', rollout('other', since + 10_000, undefined, [tokens(30_000, { input: 30_000, cached: 0, output: 1 })]))
  await put('other-sub', rollout('other-sub', since + 20_000, { id: 'other', path: '/root/x', depth: 1 }, [tokens(30_000, { input: 30_000, cached: 0, output: 1 })]))
  return root
}

it('只认本轮从这个会话分出的子 agent（含孙辈），并读出主会话的上下文峰值', async () => {
  const since = Date.now() - 120_000
  const sessions = await readCodexSessions('thread-1', { home: await home(since), since })
  expect(sessions.main).toMatchObject({ requests: 2, peakContextTokens: 211_000, contextWindow: 475_000, usage: { inputTokens: 307_000, cachedTokens: 200_000, outputTokens: 30 } })
  expect(sessions.subagents.map((agent) => [agent.path, agent.depth, agent.requests, agent.peakContextTokens, agent.usage.inputTokens])).toEqual([
    ['/root/evidence', 1, 2, 146_000, 266_000], ['/root/evidence/probe', 2, 1, 50_000, 50_000]])
  expect(describeCodexSessions(sessions.main, sessions.subagents)).toBe(
    '主会话 2 次模型请求，上下文峰值 211K／窗口 475K（44%）。Codex 原生子 agent 2 个，用量已计入本节点：/root/evidence（2 次请求，输入 266K，上下文峰值 146K）；/root/evidence/probe（1 次请求，输入 50K，上下文峰值 50K）')
})

it('没有会话目录、记录损坏或没有子 agent 时安静返回', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'meshonal-codex-home-')); homes.push(empty)
  expect(await readCodexSessions('thread-1', { home: empty, since: Date.now() })).toEqual({ subagents: [] })
  const since = Date.now() - 60_000
  const root = await home(since)
  const date = new Date(since)
  await writeFile(join(root, 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'), 'rollout-broken.jsonl'), '不是 JSON\n{')
  expect((await readCodexSessions('other-sub', { home: root, since })).subagents).toEqual([])
  expect(describeCodexSessions(undefined, [])).toBeUndefined()
})

it('适配器把子 agent 补进轨迹和用量：结果用量是主会话加子 agent，用量事件只补增量', async () => {
  const since = Date.now() - 1_000
  const root = await home(since)
  const output = '{"type":"thread.started","thread_id":"thread-1"}\n{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"完成"}}\n'
    + '{"type":"turn.completed","usage":{"input_tokens":307000,"cached_input_tokens":200000,"output_tokens":30}}'
  vi.mocked(runProcess).mockImplementation(async (_bin, _args, _req, options) => {
    output.split('\n').forEach(line => options?.onLine?.(line))
    return { ok: true, stdout: output, stderr: '', exitCode: 0 }
  })
  const events: HarnessEvent[] = []
  const result = await createCodexHarness().run({ prompt: 'task', cwd: tmpdir(), env: { CODEX_HOME: root } }, event => events.push(event))
  expect(result).toMatchObject({ ok: true, usage: { inputTokens: 307_000 + 266_000 + 50_000, cachedTokens: 200_000 + 240_000 + 10_000, outputTokens: 30 + 9 + 2 } })
  const usage = events.filter((event) => event.type === 'usage').map((event) => event.type === 'usage' && event.usage.inputTokens)
  expect(usage).toEqual([307_000, 316_000])
  expect(events.filter((event) => event.type === 'tool_call' && event.tool === 'spawn_agent').map((event) => event.type === 'tool_call' && event.input)).toEqual(['/root/evidence', '/root/evidence/probe'])
  expect(events.at(-1)).toMatchObject({ type: 'message', role: 'system', text: expect.stringContaining('Codex 原生子 agent 2 个') })
})
