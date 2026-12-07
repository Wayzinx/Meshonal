import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { initProject, type HarnessAdapter } from '@meshonal/core'
import { routes, type RequestContext } from './routes.js'
import { startAgentInstall, type AgentInstallJob, type AgentSetupView } from './agent-setup.js'

const dirs: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
const adapter = (id: string, availability: Awaited<ReturnType<HarnessAdapter['available']>>): HarnessAdapter =>
  ({ id, displayName: id, capabilities: {}, available: async () => availability, run: async () => ({ ok: true, finalText: '' }) })

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'meshonal-agent-setup-')); dirs.push(dir)
  vi.stubEnv('MESHONAL_SECRETS_FILE', join(dir, 'secrets.json'))
  vi.stubEnv('MESHONAL_AGENTS_DIR', join(dir, 'agents'))
  const stores = await initProject(join(dir, 'space'))
  stores.config.members = [{ id: 'owner', name: 'Owner', role: 'owner' }, { id: 'member', name: 'Member', role: 'member' }]
  const harnesses: Record<string, HarnessAdapter> = {
    'gemini-cli': adapter('gemini-cli', { ok: false, reason: 'Process error: spawn gemini ENOENT' }),
    dsh: adapter('dsh', { ok: true, ownReady: false, ownReason: '还没配置 DeepSeek API Key（DEEPSEEK_API_KEY）' }),
    codex: adapter('codex', { ok: true }),
    mock: adapter('mock', { ok: true }),
  }
  const router = routes(new Set(), undefined, { resolveRuntime: async () => ({ stores, profiles: {}, harnesses, knowledge: [] }) })
  const request = async <T>(path: string, method = 'GET', value?: unknown, user = 'owner'): Promise<T> => {
    const url = new URL(path, 'http://localhost')
    const match = router.match(method, url.pathname)!
    const stream = Readable.from(value === undefined ? [] : [JSON.stringify(value)]) as IncomingMessage
    stream.headers = { 'x-meshonal-user': user }; stream.url = path; stream.method = method
    return match.handler({ stores, request: stream, response: {} as ServerResponse, url, params: match.params } satisfies RequestContext) as Promise<T>
  }
  return { dir, request, stores }
}

it('按状态列出：没装给 npm 安装命令（装进 Meshonal 自己的目录），没登录给原因、登录命令和可填的密钥；没有配方的不列', async () => {
  const f = await fixture()
  const bin = join(f.dir, 'agents', 'bin')
  await mkdir(bin, { recursive: true }); await writeFile(join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  await writeFile(join(bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  vi.stubEnv('PATH', '/usr/bin:/bin')
  const view = await f.request<AgentSetupView>('/api/space/runtime/agents')
  expect(view.machine.id).toBe('hub')
  expect(view.agents.map(agent => agent.harness)).toEqual(['gemini-cli', 'dsh', 'codex'])
  expect(view.agents[0]).toMatchObject({ state: 'missing', install: { kind: 'npm', command: `npm install -g --prefix ${join(f.dir, 'agents')} @google/gemini-cli` },
    keys: [{ env: 'GEMINI_API_KEY', present: false }], login: { command: expect.stringMatching(/gemini'?$/) } })
  expect(view.agents[1]).toMatchObject({ state: 'needs_login', reason: expect.stringContaining('DEEPSEEK_API_KEY'), keys: [{ env: 'DEEPSEEK_API_KEY', present: false }] })
  expect(view.agents[2]).toMatchObject({ state: 'auth_unknown', login: { command: expect.stringContaining(`${bin}/codex`) } })
  expect(view.agents[2]!.install).toBeUndefined()
})

it('给 agent 填密钥：按 agent 隔开的名字存进本机密钥库，只回状态不回值；不认识的变量和非 owner 拒绝', async () => {
  const f = await fixture()
  const status = await f.request('/api/space/runtime/agents/dsh/keys/DEEPSEEK_API_KEY', 'PUT', { value: 'sk-synthetic-deepseek-1234', reason: '接 DeepSeek' })
  expect(status).toEqual({ name: 'MESHONAL_DSH_DEEPSEEK_API_KEY', source: 'local' })
  expect(JSON.parse(await readFile(join(f.dir, 'secrets.json'), 'utf8'))).toEqual({ MESHONAL_DSH_DEEPSEEK_API_KEY: 'sk-synthetic-deepseek-1234' })
  const view = await f.request<AgentSetupView>('/api/space/runtime/agents')
  expect(view.agents.find(agent => agent.harness === 'dsh')!.keys).toEqual([expect.objectContaining({ env: 'DEEPSEEK_API_KEY', present: true })])
  expect(JSON.stringify(view)).not.toContain('sk-synthetic')
  await expect(f.request('/api/space/runtime/agents/dsh/keys/OPENAI_API_KEY', 'PUT', { value: 'x', reason: 'r' })).rejects.toMatchObject({ status: 404 })
  await expect(f.request('/api/space/runtime/agents/dsh/keys/DEEPSEEK_API_KEY', 'PUT', { value: 'x', reason: 'r' }, 'member')).rejects.toMatchObject({ status: 403 })
})

it('一键安装：后台跑配方、日志可轮询、装完用 --version 验证；同一个 agent 不重复装', async () => {
  const f = await fixture()
  // 假的 npm 等去重断言结束，再按 --prefix 安装会报版本的 gemini。
  const fakeBin = join(f.dir, 'fake-bin'); await mkdir(fakeBin)
  const installRoot = join(f.dir, 'agents')
  await mkdir(installRoot)
  await writeFile(join(fakeBin, 'npm'), [
    '#!/bin/sh', 'prefix=""', 'while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && prefix="$2"; shift; done',
    'while [ ! -f "$prefix/.allow-test-install" ]; do [ -d "$prefix" ] || exit 1; sleep 0.05; done',
    'mkdir -p "$prefix/bin"', 'printf \'#!/bin/sh\\necho "0.72.0"\\n\' > "$prefix/bin/gemini"', 'chmod +x "$prefix/bin/gemini"', 'echo "added 1 package"',
  ].join('\n'), { mode: 0o755 })
  vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH}`)
  const { stores } = f
  const start = () => startAgentInstall(stores, 'gemini-cli')
  const [job, duplicate] = await Promise.all([start(), start()])
  try {
    expect(duplicate.id).toBe(job.id)
    expect(job).toMatchObject({ harness: 'gemini-cli', status: 'running' })
    expect((await f.request<AgentInstallJob>('/api/space/runtime/agents/gemini-cli/install', 'POST', { reason: '再点一次' })).id).toBe(job.id)
  } finally {
    await writeFile(join(installRoot, '.allow-test-install'), '')
  }
  await vi.waitFor(async () => expect((await f.request<AgentInstallJob>(`/api/space/runtime/agents/jobs/${job.id}`)).status).toBe('succeeded'), { timeout: 10_000 })
  const done = await f.request<AgentInstallJob>(`/api/space/runtime/agents/jobs/${job.id}`)
  expect(done).toMatchObject({ version: '0.72.0', endedAt: expect.any(String) })
  expect(done.log).toEqual(expect.arrayContaining(['added 1 package', '已安装：0.72.0']))
  await expect(f.request('/api/space/runtime/agents/jobs/nope')).rejects.toMatchObject({ status: 404 })
  await expect(f.request('/api/space/runtime/agents/mock/install', 'POST', { reason: 'r' })).rejects.toMatchObject({ status: 404 })
})
