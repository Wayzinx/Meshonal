import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { initProject, type StewardMessage, type StewardThread, type UserDevice, type UserDevicePairing } from '@meshonal/core'
import { createServer, type RunningServer } from '@meshonal/server'
import { afterEach, expect, it, vi } from 'vitest'
import { parseCliArgs } from './args.js'
import { runTeamWorker, workerDirs } from './worker.js'
import { prepareJobWorkspace } from './worker-workspace.js'

const execFileAsync = promisify(execFile)
let root: string | undefined
let hub: RunningServer | undefined
let stop: AbortController | undefined

afterEach(async () => {
  stop?.abort()
  await hub?.close()
  // 连接关闭时，已进入 Hub 的 Worker 请求可能仍在收尾写入。
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 })
  root = hub = stop = undefined
  vi.unstubAllEnvs()
})

async function gitRepo(dir: string) {
  await mkdir(dir, { recursive: true })
  for (const args of [['init', '-b', 'main'], ['config', 'user.email', 't@meshonal.dev'], ['config', 'user.name', 'T']]) await execFileAsync('git', args, { cwd: dir })
  await writeFile(join(dir, 'app.ts'), 'export const v = 1\n')
  await execFileAsync('git', ['add', '.'], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
}

it('Link 的 --dir 可重复；目录 id 由真实路径算出，家目录下显示成 ~/…', async () => {
  expect(parseCliArgs(['link', '--hub', 'https://hub.example', '--space', 'u.x', '--node', 'n', '--project', '/a', '--dir', '/b', '--dir', '/c']).options.dir).toEqual(['/b', '/c'])
  root = await realpath(await mkdtemp(join(tmpdir(), 'meshonal-dirs-')))
  const home = join(root, 'home')
  await Promise.all([mkdir(join(home, 'notes'), { recursive: true }), gitRepo(join(root, 'app'))])
  vi.stubEnv('HOME', home)
  const dirs = await workerDirs(join(root, 'app'), [join(home, 'notes'), join(root, 'app')])
  expect(dirs).toEqual([
    { id: expect.stringMatching(/^d[a-f0-9]{12}$/), label: join(root, 'app'), path: join(root, 'app'), git: true },
    { id: expect.stringMatching(/^d[a-f0-9]{12}$/), label: '~/notes', path: join(home, 'notes'), git: false },
  ])
  expect((await workerDirs(join(root, 'app'), [join(home, 'notes')])).map(dir => dir.id)).toEqual(dirs.map(dir => dir.id))
  // 家目录本身不能给 Agent
  await expect(workerDirs(join(root, 'app'), [home])).rejects.toThrow('专用工作目录')
})

it('同一会话的各轮复用同一个 worktree，结束后不删，改动累计', async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'meshonal-session-wt-')))
  const repo = join(root, 'repo'), home = join(root, 'home')
  await Promise.all([gitRepo(repo), mkdir(home)])
  vi.stubEnv('MESHONAL_LINK_DIR', join(home, '.meshonal-link'))
  const open = (jobId: string) => prepareJobWorkspace({ projectDir: repo, home, nodeId: 'mac', jobId, requestedMode: 'worktree', sessionKey: 'thread-1' })
  const first = await open('job-1')
  expect(first.cwd).toBe(join(home, '.meshonal-link', 'sessions', 'mac', 'thread-1'))
  await writeFile(join(first.cwd, 'app.ts'), 'export const v = 2\n')
  await first.cleanup()
  const second = await open('job-2')
  expect(second.cwd).toBe(first.cwd)
  expect(await readFile(join(second.cwd, 'app.ts'), 'utf8')).toBe('export const v = 2\n')
  expect((await second.collect()).changedFiles).toEqual(['app.ts'])
  expect(await readFile(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 1\n')
})

it('账号设备端到端：Link 上报项目根下的目录，按选择跑 Claude Code；续接和 worktree 复用原会话', async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'meshonal-account-link-')))
  const home = join(root, 'home'), bin = join(root, 'bin'), app = join(root, 'work', 'app'), notes = join(root, 'work', 'notes')
  await Promise.all([mkdir(home), mkdir(bin), mkdir(notes, { recursive: true }), gitRepo(app)])
  await writeFile(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.0.0'); process.exit(0) }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0) }
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(require('node:path').join(process.env.HOME, 'claude.jsonl'), JSON.stringify({ cwd: process.cwd(), args, prompt }) + '\\n');
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : undefined;
const session = resume ?? 'cc-' + Date.now();
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' }));
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'echo:' + prompt.trim() }] } }));
console.log(JSON.stringify({ type: 'result', session_id: session, result: 'echo:' + prompt.trim(), usage: { input_tokens: 1, output_tokens: 1 } }));
`, { mode: 0o700 })
  vi.stubEnv('HOME', home)
  vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter))
  vi.stubEnv('MESHONAL_TEAM_NODES', undefined)
  vi.stubEnv('MESHONAL_LINK_DIR', undefined)
  const spaces = join(root, 'spaces')
  const stores = await initProject(join(spaces, 'alpha'))
  await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({ ...stores.config, space: { id: 'alpha' }, members: [{ id: 'owner', name: 'Owner', role: 'owner' }] }))
  hub = await createServer({ spacesDir: spaces, port: 0 })
  const api = async <T>(path: string, method = 'GET', input?: object): Promise<T> => {
    const response = await fetch(hub!.url + path, { method, headers: { 'content-type': 'application/json', 'x-meshonal-user': 'owner' }, body: input ? JSON.stringify(input) : undefined })
    expect(response.ok, `${method} ${path}`).toBe(true)
    return response.json() as Promise<T>
  }
  const pairing = await api<UserDevicePairing>('/api/me/devices', 'POST', { displayName: 'Mac', platform: 'mac' })
  const linked = await fetch(`${hub.url}/api/team-worker/v1/${pairing.scope}/${pairing.device.id}/link`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'auto', session: 'x', code: pairing.code }),
  })
  const { token } = await linked.json() as { token: string }
  stop = new AbortController()
  const running = runTeamWorker({ hub: hub.url, space: pairing.scope, node: pairing.device.id, harness: 'claude-code', project: app, workspaceRoots: [join(root, 'work')], token }, stop.signal)
  const device = await vi.waitFor(async () => {
    const [found] = await api<UserDevice[]>('/api/me/devices')
    expect(found).toMatchObject({ status: 'online', dirs: [{ git: true }, { label: notes }], agents: expect.arrayContaining([
      expect.objectContaining({ harness: 'claude-code', models: expect.arrayContaining(['sonnet']) }),
    ]) })
    return found!
  }, { timeout: 10_000 })
  const [appDir, notesDir] = device.dirs!
  const log = async () => (await readFile(join(home, 'claude.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { cwd: string; args: string[]; prompt: string })
  const ask = async (text: string, thread?: string, runtime?: object) => {
    const id = thread ?? (await api<{ thread: StewardThread }>('/api/steward/threads', 'POST', { text, runtime })).thread.id
    if (thread) await api(`/api/steward/threads/${thread}/messages`, 'POST', { text })
    return vi.waitFor(async () => {
      const { messages } = await api<{ messages: StewardMessage[] }>(`/api/steward/threads/${id}`)
      const last = messages.at(-1)!
      expect(last).toMatchObject({ role: 'steward', status: 'done' })
      return { id, last }
    }, { timeout: 15_000 })
  }

  const first = await ask('hello', undefined, { device: device.id, harness: 'claude-code', dir: notesDir!.id, model: 'sonnet', effort: 'high' })
  expect(first.last.text).toBe('echo:hello')
  const again = await ask('again', first.id)
  expect(again.last.text).toBe('echo:again')
  const [one, two] = await log()
  expect(one).toMatchObject({ cwd: notes, prompt: 'hello' })
  expect(one!.args).not.toContain('--resume')
  expect(two).toMatchObject({ cwd: notes, prompt: 'again' })
  expect(two!.args).toEqual(expect.arrayContaining(['--resume', expect.stringMatching(/^cc-/)]))
  for (const { args } of [one!, two!]) {
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'sonnet'])
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'high'])
  }

  const coding = await ask('改一下', undefined, { device: device.id, harness: 'claude-code', dir: appDir!.id, workspace: 'worktree' })
  await ask('再改一下', coding.id)
  const [, , three, four] = await log()
  expect(three!.cwd).toBe(join(home, '.meshonal-link', 'sessions', device.id, coding.id))
  expect(four!.cwd).toBe(three!.cwd)
  stop.abort()
  await running
}, 60_000)
