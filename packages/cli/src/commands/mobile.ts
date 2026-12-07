import { qrToTerminal, type MobilePairStartResult, type PublicMobileSession } from '@meshonal/server'
import { UsageError, type ParsedCli } from '../args.js'
import { createPrinter } from '../output.js'

const loopbackHost = (url: string) => /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i.test(new URL(url).hostname)

async function callHub<T>(hub: string, method: string, path: string, by?: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (by) headers['x-meshonal-user'] = by
  if (method !== 'GET') headers['content-type'] = 'application/json'
  const res = await fetch(`${hub.replace(/\/+$/, '')}${path}`, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(data.error ?? `Hub 返回 HTTP ${res.status}`)
  return data as T
}

export async function runMobileCommand(cli: ParsedCli): Promise<number> {
  const [sub, ...rest] = cli.positionals
  const hub = (cli.options.hub ?? 'http://127.0.0.1:4870').replace(/\/+$/, '')
  const printer = createPrinter(cli.options.json)

  if (sub === 'pair') {
    if (rest.length > 0) throw new UsageError('用法：meshonal mobile pair [--hub <url>] [--url <手机可访问的Hub地址>] [--by <成员ID>] [--json]')
    // 不传 --url 时由 Hub 决定（MESHONAL_PUBLIC_URL 优先）；能用 CLI 配对的 Hub 一定只监听回环，自动探测局域网 IP 也连不上
    const override = cli.options.url?.trim()
    const result = await callHub<MobilePairStartResult>(hub, 'POST', '/api/mobile/pair', cli.options.by, override ? { hubUrl: override } : {})
    if (cli.options.json) {
      printer.data(result)
      return 0
    }
    const expires = new Date(result.expiresAt).toLocaleTimeString()
    printer.text([
      `${printer.colors.green('✔')} 已生成一次性手机配对二维码（有效期至 ${expires}，扫一次即失效）`,
      '',
      qrToTerminal(result.qrUri),
      '',
      `Hub 地址：${result.hubUrl}`,
      `配对链接：${result.qrUri}`,
      `手动配对码：${result.code}`,
      ...(loopbackHost(result.hubUrl) ? ['', printer.colors.yellow(
        '注意：这是本机回环地址，只有同一台电脑上的模拟器能连。真机请先把 Hub 暴露成手机可达的地址'
        + '（例如 tailscale serve --bg 4870 得到 https://<机器名>.ts.net），再用 --url 指定后重新生成。',
      )] : []),
    ].join('\n'))
    return 0
  }

  if (sub === 'ls') {
    if (rest.length > 0) throw new UsageError('用法：meshonal mobile ls [--hub <url>] [--by <成员ID>] [--json]')
    const { sessions } = await callHub<{ sessions: PublicMobileSession[] }>(hub, 'GET', '/api/mobile/sessions', cli.options.by)
    if (cli.options.json) {
      printer.data(sessions)
      return 0
    }
    if (!sessions.length) {
      printer.text('当前没有已配对的手机设备。运行 meshonal mobile pair 生成配对二维码。')
      return 0
    }
    for (const s of sessions) {
      const push = s.hasPush ? `推送已开(${s.pushProvider})` : '未开推送'
      printer.text(`${s.id}  ${s.deviceName} (${s.platform})  ${push}  最近活跃 ${s.lastSeenAt}`)
    }
    return 0
  }

  if (sub === 'revoke') {
    const id = rest[0]
    if (!id || rest.length !== 1) throw new UsageError('用法：meshonal mobile revoke <sessionId> [--hub <url>] [--by <成员ID>]')
    await callHub<{ ok: true }>(hub, 'DELETE', `/api/mobile/sessions/${encodeURIComponent(id)}`, cli.options.by, {})
    if (cli.options.json) printer.data({ revoked: id })
    else printer.text(`${printer.colors.green('✔')} 已吊销手机会话 ${id}`)
    return 0
  }

  throw new UsageError('用法：meshonal mobile <pair|ls|revoke> [--hub <url>] [--url <手机访问地址>] [--by <成员ID>]')
}
