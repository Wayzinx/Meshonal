import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { spawn as spawnChild, type ChildProcess, type spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProject, openProject, type ProjectStores } from '@meshonal/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRouter } from './router.js'
import type { Handler } from './routes.js'
import { TeamAdmissions, validateSshConfig } from './team-admissions.js'
import { listSpaceDevices, teamDeviceRoutes } from './team-device-routes.js'
import { buildRemoteSshScript, buildSshArgs, SshDeviceManager } from './team-ssh.js'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'meshonal-team-ssh-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function createSpace(id: string) {
  const dir = join(root, id)
  const stores = await initProject(dir)
  await writeFile(join(dir, 'meshonal.config.json'), JSON.stringify({
    ...stores.config,
    space: { id },
    members: [
      { id: 'owner', name: 'Owner', role: 'owner' },
      { id: 'viewer', name: 'Viewer', role: 'viewer' },
    ],
  }))
  return openProject(dir)
}

function fakeSshProcess() {
  const proc = new EventEmitter() as ChildProcess & { stdinData: string; killedSignals: string[] }
  const stdin = new PassThrough()
  const stderr = new PassThrough()
  proc.stdinData = ''
  proc.killedSignals = []
  stdin.on('data', (chunk: Buffer) => { proc.stdinData += chunk.toString('utf8') })
  Object.assign(proc, {
    stdin,
    stderr,
    exitCode: null,
    signalCode: null,
    kill(sig: NodeJS.Signals = 'SIGTERM') {
      proc.killedSignals.push(sig)
      ;(proc as { signalCode: NodeJS.Signals | null }).signalCode = sig
      proc.emit('close', null, sig)
      return true
    },
  })
  return proc
}

async function callRoute(router: ReturnType<typeof createRouter<Handler>>, stores: ProjectStores, method: string, path: string, user: string, payload?: object) {
  const matched = router.match(method, path)
  if (!matched) throw new Error(`missing route ${method} ${path}`)
  const text = payload === undefined ? '' : JSON.stringify(payload)
  const req = Readable.from(text ? [Buffer.from(text)] : []) as IncomingMessage
  req.method = method
  req.url = path
  req.headers = { 'content-type': 'application/json', 'x-meshonal-user': user }
  let code = 200
  const res = {
    setHeader() {},
    writeHead(status: number) { code = status; return res },
    end() { return res },
  } as unknown as ServerResponse
  try {
    const data = await matched.handler({ stores, request: req, response: res, url: new URL(path, 'http://127.0.0.1'), params: matched.params })
    return { status: code, data }
  } catch (error) {
    return { status: (error as { status?: number }).status ?? 500, data: { error: error instanceof Error ? error.message : String(error) } }
  }
}

describe('Persona 风格 SSH 托管直连设备', () => {
  it('校验 SSH 参数并防御选项注入、根目录和空路径', () => {
    expect(validateSshConfig({ target: 'dev@10.0.0.10', projectDir: '~/work/demo-app', concurrency: 3, worktree: true }))
      .toEqual({ target: 'dev@10.0.0.10', projectDir: '~/work/demo-app', concurrency: 3, worktree: true })
    for (const bad of [
      { target: '-oProxyCommand=evil', projectDir: '/tmp/a' },
      { target: 'user@host;rm -rf /', projectDir: '/tmp/a' },
      { target: 'user@host', projectDir: '~/' },
      { target: 'user@host', projectDir: '/' },
      { target: 'user@host', projectDir: 'relative/path' },
      { target: 'user@host', projectDir: '/tmp/a', port: 70000 },
    ]) {
      expect(() => validateSshConfig(bad)).toThrow()
    }

    const remoteScript = buildRemoteSshScript({
      spaceId: 'demo', nodeId: 'ssh-1', harness: 'auto', projectDir: '~/work/demo-app',
      remotePort: 31234, tags: ['devbox', 'linux'], concurrency: 3, worktree: true,
    })
    expect(remoteScript).toContain('--noproxy "*"')
    expect(remoteScript).toContain('http://127.0.0.1:31234/downloads/meshonal-link.mjs')
    expect(remoteScript).toContain('worker')
    expect(remoteScript).toContain('--harness')
    expect(remoteScript).toContain('auto')
    expect(remoteScript).toContain('--worktree')

    const sshArgs = buildSshArgs({ target: 'dev@10.0.0.10', port: 2222, hubPort: 4871, remotePort: 31234, remoteCommand: remoteScript })
    expect(sshArgs).toContain('BatchMode=yes')
    expect(sshArgs).toContain('ExitOnForwardFailure=yes')
    expect(sshArgs).toContain('127.0.0.1:31234:127.0.0.1:4871')
    expect(sshArgs[sshArgs.indexOf('--') + 1]).toBe('dev@10.0.0.10')
  })

  it('Owner 一键添加 SSH 设备：经 stdin 喂入随机 token（不落命令行），支持重连轮换与撤销自动断链', async () => {
    const stores = await createSpace('demo')
    const admissions = new TeamAdmissions(join(root, '.meshonal-team-link'), undefined)
    const spawned: Array<{ cmd: string; args: string[]; proc: ReturnType<typeof fakeSshProcess> }> = []
    const manager = new SshDeviceManager(admissions, {
      probeMs: 30,
      backoffBaseMs: 50,
      spawnFn: ((cmd: string, args: string[]) => {
        const proc = fakeSshProcess()
        spawned.push({ cmd, args, proc })
        return proc
      }) as unknown as typeof spawn,
    })
    manager.setHubPort(4871)

    const router = createRouter<Handler>()
    teamDeviceRoutes(router.add, admissions, manager)

    // 非 Owner 被拒
    const denied = await callRoute(router, stores, 'POST', '/api/space/devices/ssh', 'viewer', {
      displayName: 'devbox-01', platform: 'linux', ssh: { target: 'dev@10.0.0.10', projectDir: '~/work/demo-app' },
    })
    expect(denied.status).toBe(403)

    // Owner 一键添加并自动建立托管 SSH 隧道
    const created = await callRoute(router, stores, 'POST', '/api/space/devices/ssh', 'owner', {
      displayName: 'devbox-01', platform: 'linux', harness: 'auto', tags: ['devbox', 'linux'],
      ssh: { target: 'dev@10.0.0.10', projectDir: '~/work/demo-app', concurrency: 3, worktree: true },
    })
    expect(created.status).toBe(200)
    const dev = created.data as { nodeId: string; source: string; sshState: string }
    expect(dev.source).toBe('ssh')
    expect(dev.sshState).toBe('connected')
    expect(spawned).toHaveLength(1)
    const firstToken = spawned[0]!.proc.stdinData.trim()
    expect(firstToken.length).toBeGreaterThanOrEqual(32)
    // token 绝不出现在命令行参数中
    expect(spawned[0]!.args.join(' ')).not.toContain(firstToken)
    // 新 token 能直接通过 Worker 准入校验
    await expect(admissions.authorize('demo', dev.nodeId, firstToken, async a => a.harness)).resolves.toBe('auto')

    // 设备列表展示 SSH 信息与连接状态
    const inventory = await listSpaceDevices(stores, admissions, manager)
    expect(inventory.devices).toHaveLength(1)
    expect(inventory.devices[0]).toMatchObject({
      nodeId: dev.nodeId, source: 'ssh', displayName: 'devbox-01', sshState: 'connected',
      ssh: { target: 'dev@10.0.0.10', projectDir: '~/work/demo-app', concurrency: 3, worktree: true },
    })

    // 点击重连：轮换新临时 token 并停掉旧 SSH 进程
    const reconn = await callRoute(router, stores, 'POST', `/api/space/devices/${dev.nodeId}/reconnect`, 'owner')
    expect(reconn.status).toBe(200)
    expect(spawned).toHaveLength(2)
    expect(spawned[0]!.proc.killedSignals).toContain('SIGTERM')
    const secondToken = spawned[1]!.proc.stdinData.trim()
    expect(secondToken).not.toBe(firstToken)
    await expect(admissions.authorize('demo', dev.nodeId, firstToken, async a => a.harness)).rejects.toMatchObject({ status: 401 })
    await expect(admissions.authorize('demo', dev.nodeId, secondToken, async a => a.harness)).resolves.toBe('auto')

    // 撤销设备：自动杀掉托管 SSH 隧道并清除登记
    const removed = await callRoute(router, stores, 'DELETE', `/api/space/devices/${dev.nodeId}`, 'owner')
    expect(removed.status).toBe(200)
    expect(spawned[1]!.proc.killedSignals).toContain('SIGTERM')
    expect((await listSpaceDevices(stores, admissions, manager)).devices).toEqual([])
    await manager.close()
  })

  it('SSH 认证失败（Permission denied）直接给出中文诊断且不死循环重试', async () => {
    const stores = await createSpace('demo')
    const admissions = new TeamAdmissions(join(root, '.meshonal-team-link'), undefined)
    const manager = new SshDeviceManager(admissions, {
      probeMs: 200,
      spawnFn: (() => {
        const proc = fakeSshProcess()
        setTimeout(() => {
          proc.stderr!.write('dev@10.0.0.10: Permission denied (publickey).\n')
          ;(proc as { exitCode: number | null }).exitCode = 255
          proc.emit('close', 255, null)
        }, 10)
        return proc
      }) as unknown as typeof spawn,
    })
    manager.setHubPort(4871)
    const { record, token } = await admissions.enrollSsh('demo', 'ssh-fail', async () => {},
      { displayName: 'devbox', platform: 'linux' },
      { target: 'dev@10.0.0.10', projectDir: '~/work/demo-app' })
    const status = await manager.connect('demo', record, token)
    expect(status.state).toBe('error')
    expect(status.lastError).toContain('SSH 认证失败')
    await manager.close()
  })
})

describe('远端引导脚本（真实 sh 执行，node / curl 用桩替换）', () => {
  it('展开 ~/ 项目目录；重连时只结束本节点的上一代 Worker', async () => {
    const home = join(root, 'home')
    const bin = join(home, '.local', 'bin')
    await mkdir(join(home, 'work', 'proj'), { recursive: true })
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'curl'), '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; fi; shift; done\n', { mode: 0o755 })
    // 桩 Worker：记下自己的 pid 和参数，然后一直挂着，模拟连着死端口空转
    await writeFile(join(bin, 'node'), '#!/bin/sh\necho "$$ $*" >> "$HOME/calls"\nwhile :; do sleep 1; done\n', { mode: 0o755 })
    const launch = (nodeId: string) => spawnChild('/bin/sh', ['-c', buildRemoteSshScript({
      spaceId: 'ddt', nodeId, harness: 'auto', projectDir: '~/work/proj', remotePort: 31234,
    })], { env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: 'ignore' })
    const calls = async () => (await readFile(join(home, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
    const started = async (count: number) => {
      await vi.waitFor(async () => expect(await calls()).toHaveLength(count), { timeout: 5000 })
      return Number((await calls())[count - 1]!.split(' ')[0])
    }
    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
    try {
      launch('ssh-1')
      const first = await started(1)
      expect((await calls())[0]!.endsWith(`--project ${join(home, 'work', 'proj')}`)).toBe(true)
      launch('ssh-10')
      const other = await started(2)
      launch('ssh-1')
      const second = await started(3)
      await vi.waitFor(() => expect(alive(first)).toBe(false), { timeout: 5000 })
      expect(alive(other)).toBe(true)
      expect(alive(second)).toBe(true)
      expect(await readFile(join(home, '.meshonal-link', 'worker-ddt-ssh-1.pid'), 'utf8')).toBe(`${second}\n`)
    } finally {
      for (const line of await calls()) {
        try { process.kill(Number(line.split(' ')[0]), 'SIGKILL') } catch { /* 已退出 */ }
      }
    }
  })
})
