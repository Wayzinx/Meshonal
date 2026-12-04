import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject, type DeviceSetupTaskView } from '@meshonal/core'
import { routes, type RequestContext } from './routes.js'
import { TeamAdmissions } from './team-admissions.js'
import { teamWorkerApi } from './team-hub-http.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

function mockResponse() {
  let status = 200
  let raw = ''
  const headers: Record<string, string> = {}
  const response = {
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = value },
    getHeader(name: string) { return headers[name.toLowerCase()] },
    writeHead(code: number, h?: Record<string, string>) {
      status = code
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v
    },
    end(chunk?: string | Buffer) { if (chunk) raw += chunk.toString('utf8') },
  } as unknown as ServerResponse
  return {
    response,
    status: () => status,
    json: <T>() => JSON.parse(raw) as T,
  }
}

describe('Hub ↔ Worker 远端设备挂起配置协议（docs/design/42 §6）', () => {
  it('支持 install / set-key（内存一次性下发不落盘）/ login / probe 与 setup-report 闭环', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-team-setup-'))
    dirs.push(root)
    const stores = await initProject(join(root, 'space'))
    stores.config.space = { id: 'lab' }
    stores.config.members = [
      { id: 'owner', name: 'Owner', role: 'owner' },
      { id: 'member', name: 'Member', role: 'member' },
    ]
    await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify(stores.config))
    const admissions = new TeamAdmissions(join(root, '.meshonal-team-link'), undefined)
    const router = routes(new Set(), undefined, { teamAdmissions: admissions })
    const workerHandler = teamWorkerApi(admissions, async (id) => (id === 'lab' ? stores : undefined))

    const api = async <T>(method: string, path: string, payload?: unknown, user = 'owner'): Promise<T> => {
      const url = new URL(path, 'http://127.0.0.1')
      const match = router.match(method, url.pathname)!
      const req = Readable.from(payload === undefined ? [] : [JSON.stringify(payload)]) as IncomingMessage
      req.headers = { 'x-meshonal-user': user, 'content-type': 'application/json' }
      req.url = path
      req.method = method
      const res = mockResponse()
      return match.handler({ stores, request: req, response: res.response, url, params: match.params } satisfies RequestContext) as Promise<T>
    }

    const workerCall = async <T>(nodeId: string, action: string, payload: unknown, token?: string): Promise<T> => {
      const url = new URL(`/api/team-worker/v1/lab/${nodeId}/${action}`, 'http://127.0.0.1')
      const req = Readable.from([JSON.stringify(payload)]) as IncomingMessage
      req.method = 'POST'
      req.url = url.pathname
      req.headers = {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      }
      Object.defineProperty(req, 'socket', { value: { remoteAddress: '127.0.0.1' } })
      const res = mockResponse()
      await workerHandler(req, res.response, url)
      expect(res.status()).toBe(200)
      return res.json<T>()
    }

    // 1. 配对一台自动发现设备并上线一次 poll
    const link = await api<{ nodeId: string; code: string }>('POST', '/api/space/devices/link', {
      displayName: 'Devbox', platform: 'linux', harness: 'auto',
    })
    const { token } = await workerCall<{ token: string }>(link.nodeId, 'link', { code: link.code, harness: 'auto' })
    const session = 'sess-1'

    // 离线前操作应 409
    await expect(api('POST', `/api/space/devices/${link.nodeId}/agents/gemini-cli/install`, { reason: '安装' }))
      .rejects.toMatchObject({ status: 409 })

    // Worker 首次 poll 上报含缺失与已装 Agent
    await workerCall(link.nodeId, 'poll', {
      session, harness: 'auto', poll: 1, platform: 'linux',
      agents: [
        { harness: 'dsh', displayName: 'DeepSeek Harness', transport: 'cli', available: false, state: 'needs_login', keys: [{ env: 'DEEPSEEK_API_KEY', label: 'Key', present: false }] },
        { harness: 'gemini-cli', displayName: 'Gemini CLI', transport: 'cli', available: false, state: 'missing', installable: 'npm', installCommand: 'npm install -g --prefix ~/.meshonal/agents @google/gemini-cli' },
      ],
    }, token)

    // 非 owner 拒绝，未知密钥变量拒绝
    await expect(api('PUT', `/api/space/devices/${link.nodeId}/agents/dsh/keys/DEEPSEEK_API_KEY`, { value: 'sk-1', reason: 'r' }, 'member'))
      .rejects.toMatchObject({ status: 403 })
    await expect(api('PUT', `/api/space/devices/${link.nodeId}/agents/dsh/keys/NOPE`, { value: 'sk-1', reason: 'r' }))
      .rejects.toMatchObject({ status: 404 })

    // 2. 下发一次性密钥：任务视图和审计日志均不含明文；首次 poll 领取后立即销毁
    const keyTask = await api<DeviceSetupTaskView>('PUT', `/api/space/devices/${link.nodeId}/agents/dsh/keys/DEEPSEEK_API_KEY`, {
      value: 'sk-ephemeral-secret-1234', reason: '接入 DeepSeek',
    })
    expect(keyTask.status).toBe('queued')
    expect(JSON.stringify(keyTask)).not.toContain('sk-ephemeral-secret-1234')
    const auditLog = await readFile(join(stores.meshonalDir, 'space-events.jsonl'), 'utf8')
    expect(auditLog).not.toContain('sk-ephemeral-secret-1234')

    const poll2 = await workerCall<{ job: unknown; setup?: { id: string; kind: string; agent: string; env?: string; value?: string } }>(link.nodeId, 'poll', {
      session, harness: 'auto', poll: 2,
    }, token)
    expect(poll2.setup).toEqual({
      id: keyTask.id, kind: 'set-key', agent: 'dsh', env: 'DEEPSEEK_API_KEY', value: 'sk-ephemeral-secret-1234',
    })
    // Hub state.json 绝不存密钥明文
    const stateJson = await readFile(join(stores.meshonalDir, 'runs', '.team-hub', 'state.json'), 'utf8')
    expect(stateJson).not.toContain('sk-ephemeral-secret-1234')

    // 下一次 poll 不会重复下发
    const poll3 = await workerCall<{ job: unknown; setup?: unknown }>(link.nodeId, 'poll', {
      session, harness: 'auto', poll: 3,
    }, token)
    expect(poll3.setup).toBeUndefined()

    // 3. Worker 回报 setup-report（带刷新后的 agents），列表立即更新
    await workerCall(link.nodeId, 'setup-report', {
      session, harness: 'auto', id: keyTask.id, status: 'succeeded',
      log: ['已写入本机密钥库（0600）：DEEPSEEK_API_KEY'],
      agents: [
        { harness: 'dsh', displayName: 'DeepSeek Harness', transport: 'cli', available: true, state: 'ready', keys: [{ env: 'DEEPSEEK_API_KEY', label: 'Key', present: true }] },
        { harness: 'gemini-cli', displayName: 'Gemini CLI', transport: 'cli', available: false, state: 'missing', installable: 'npm' },
      ],
    }, token)

    const fetched = await api<DeviceSetupTaskView>('GET', `/api/space/devices/${link.nodeId}/setup-tasks/${keyTask.id}`)
    expect(fetched.status).toBe('succeeded')
    expect(JSON.stringify(fetched)).not.toContain('sk-ephemeral-secret-1234')

    const devices = await api<{ devices: Array<{ nodeId: string; agents?: Array<{ harness: string; state?: string }> }> }>('GET', '/api/space/devices')
    expect(devices.devices[0]?.agents?.find((a) => a.harness === 'dsh')?.state).toBe('ready')

    // 4. 远端登录回报 waiting_auth（含 authUrl + deviceCode）
    const loginTask = await api<DeviceSetupTaskView>('POST', `/api/space/devices/${link.nodeId}/agents/codex/login`, { reason: '登录 Codex' })
    const poll4 = await workerCall<{ setup?: { id: string; kind: string; agent: string } }>(link.nodeId, 'poll', { session, harness: 'auto', poll: 4 }, token)
    expect(poll4.setup).toEqual({ id: loginTask.id, kind: 'login', agent: 'codex' })
    await workerCall(link.nodeId, 'setup-report', {
      session, harness: 'auto', id: loginTask.id, status: 'waiting_auth',
      authUrl: 'https://auth.openai.com/device',
      deviceCode: 'WXYZ-5678',
      log: ['Visit https://auth.openai.com/device and enter WXYZ-5678'],
    }, token)
    const waiting = await api<DeviceSetupTaskView>('GET', `/api/space/devices/${link.nodeId}/setup-tasks/${loginTask.id}`)
    expect(waiting).toMatchObject({ status: 'waiting_auth', authUrl: 'https://auth.openai.com/device', deviceCode: 'WXYZ-5678' })
  })
})
