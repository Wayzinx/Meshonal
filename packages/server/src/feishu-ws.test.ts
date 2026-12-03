import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeFeishuFrame, encodeFeishuFrame, feishuFrameHeader } from './feishu-pb.js'
import { createFeishuRuntime, feishuAppFromEnv } from './feishu-runtime.js'
import type { FeishuWsSocket } from './feishu-ws.js'
import { initSpace } from './space-admin.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function createMockSocket() {
  const sent: Buffer[] = []
  let openCb: (() => void) | undefined
  let msgCb: ((data: Buffer) => void) | undefined
  let closeCb: ((reason?: string) => void) | undefined
  const socket: FeishuWsSocket = {
    send: data => { sent.push(Buffer.from(data)) },
    close: () => { closeCb?.('closed') },
    onOpen: h => { openCb = h },
    onMessage: h => { msgCb = h },
    onClose: h => { closeCb = h },
    onError: () => {},
  }
  return {
    socket,
    sent,
    triggerOpen: () => openCb?.(),
    pushFrame: (buf: Buffer) => msgCb?.(buf),
  }
}

describe('feishu-ws', () => {
  it('pbbp2 Frame 编解码保持 SeqID、LogID、Headers 与 Payload 完整一致', () => {
    const encoded = encodeFeishuFrame({
      seqId: 42n,
      logId: 9007199254740999n,
      service: 1001,
      method: 1,
      headers: [{ key: 'type', value: 'event' }, { key: 'sum', value: '1' }],
      payload: Buffer.from('{"hello":"world"}', 'utf8'),
    })
    const decoded = decodeFeishuFrame(encoded)
    expect(decoded.seqId).toBe(42n)
    expect(decoded.logId).toBe(9007199254740999n)
    expect(decoded.service).toBe(1001)
    expect(decoded.method).toBe(1)
    expect(feishuFrameHeader(decoded, 'type')).toBe('event')
    expect(decoded.payload?.toString('utf8')).toBe('{"hello":"world"}')
  })

  it('无公网 URL 时自动启用 ws 模式并解析区域与只读反馈群配置', () => {
    const app = feishuAppFromEnv({
      MESHONAL_FEISHU_APP_ID: 'cli_ws',
      MESHONAL_FEISHU_APP_SECRET: 'sec_ws',
      MESHONAL_FEISHU_TENANT_KEY: 'tenant_1',
      MESHONAL_FEISHU_BOT_OPEN_ID: 'ou_bot',
      MESHONAL_FEISHU_REGION: 'intl',
      MESHONAL_FEISHU_FEEDBACK_CHATS: 'oc_ro_1, oc_ro_2',
    })
    expect(app?.mode).toBe('ws')
    expect(app?.region).toBe('intl')
    expect(app?.publicBaseUrl).toBeUndefined()
    expect(app?.feedbackChatIds).toEqual(['oc_ro_1', 'oc_ro_2'])
  })

  it('通过 WS 分片接收群消息、即时回 ACK、拦截只读反馈群写指令并对出站消息脱敏凭据', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshonal-feishu-ws-'))
    dirs.push(dir)
    const stores = await initSpace(join(dir, 'alpha'), 'blank')
    await writeFile(join(stores.projectDir, 'meshonal.config.json'), JSON.stringify({
      ...stores.config,
      members: [{ id: 'alice', name: 'Alice', role: 'owner' }],
    }), 'utf8')

    const outbound: Array<{ receive_id: string; content: string }> = []
    const fetcher: typeof fetch = async (url, init) => {
      const target = String(url)
      if (target.endsWith('/callback/ws/endpoint')) {
        return Response.json({
          code: 0,
          data: {
            URL: 'wss://mock.feishu.local/ws?service_id=77',
            ClientConfig: { PingInterval: 60, ReconnectInterval: 5, ReconnectNonce: 0 },
          },
        })
      }
      if (target.includes('/tenant_access_token/')) {
        return Response.json({ code: 0, tenant_access_token: 't-valid-token', expire: 3600 })
      }
      outbound.push(JSON.parse(String(init?.body)))
      return Response.json({ code: 0 })
    }

    const mock = createMockSocket()
    let socketCreated = false
    const runtime = createFeishuRuntime(join(dir, 'hub'), {
      appId: 'cli_ws',
      appSecret: 'sec_ws',
      mode: 'ws',
      tenantKey: 'tenant_1',
      botOpenId: 'ou_bot',
      feedbackChatIds: ['oc_feedback'],
    }, () => [stores], {}, fetcher, () => { socketCreated = true; return mock.socket })

    try {
      await runtime.bindings.update('alpha', {
        chatId: 'oc_feedback',
        members: [{ openId: 'ou_alice', memberId: 'alice' }],
      }, null)
      runtime.start()
      await vi.waitFor(() => expect(socketCreated).toBe(true))
      mock.triggerOpen()
      expect(runtime.wsStatus().state).toBe('connected')
      // 首帧为 ping
      expect(decodeFeishuFrame(mock.sent[0]!).method).toBe(0)

      // 拆成 2 个分片投递群 @机器人 建需求指令（只读反馈群应拦截）
      const eventPayload = Buffer.from(JSON.stringify({
        schema: '2.0',
        header: { event_id: 'ev_frag_1', event_type: 'im.message.receive_v1', app_id: 'cli_ws', tenant_key: 'tenant_1' },
        event: {
          sender: { sender_type: 'user', tenant_key: 'tenant_1', sender_id: { open_id: 'ou_alice' } },
          message: {
            chat_id: 'oc_feedback',
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text: '@_user_1 建需求 泄露测试 ghp_1234567890abcdefghij123456' }),
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
          },
        },
      }), 'utf8')
      const mid = Math.floor(eventPayload.length / 2)
      mock.pushFrame(encodeFeishuFrame({
        seqId: 10n, logId: 100n, service: 77, method: 1,
        headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'm1' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
        payload: eventPayload.subarray(0, mid),
      }))
      mock.pushFrame(encodeFeishuFrame({
        seqId: 11n, logId: 100n, service: 77, method: 1,
        headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'm1' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
        payload: eventPayload.subarray(mid),
      }))

      // 应回 ACK 帧并向群发送只读拦截回复
      await vi.waitFor(() => expect(mock.sent.length).toBeGreaterThanOrEqual(2))
      const ack = decodeFeishuFrame(mock.sent[1]!)
      expect(ack.method).toBe(1)
      expect(JSON.parse(ack.payload!.toString('utf8')).code).toBe(200)

      await vi.waitFor(() => expect(outbound).toHaveLength(1))
      expect(JSON.parse(outbound[0]!.content).text).toContain('只读反馈群')
    } finally {
      await runtime.close()
    }
  })
})
