import { createServer, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { estimateTokens, resolveSecret as defaultResolveSecret, type BridgeConfig, type Effort, type ProviderBridge, type ProviderBridgeOpenOptions, type ProviderConfig, type ProviderProtocol } from '@meshonal/core'
import { endpoint, headers, retryAfterOf } from '../providers/http.js'
import { mapRequest, upstreamBody } from './request.js'
import { upstreamEvents, upstreamMessage } from './upstream.js'
import { downstream } from './downstream.js'
import { geminiEndpoint, geminiHeaders, geminiUpstreamBody, geminiUpstreamEvents } from './gemini.js'
import { buildBridgeMiddlewares, LoopAbortError, type BridgeMiddleware, type BridgeMiddlewareContext } from './middleware.js'
import { PrivacyMaskError, PrivacySession } from './privacy.js'
import { ProviderGroupRouter, type ResolvedGroupCandidate } from './router.js'
import type { StreamEvent, Wire } from './wire.js'

interface Route {
  id: string
  target: ProviderConfig & { id: string }
  accept: ProviderProtocol
  token: string
  model?: string
  effort?: Effort
  affinityKey?: string
  privacy?: PrivacySession
  privacyInitError?: string
  group?: ProviderBridgeOpenOptions['group']
  middlewareConfig?: BridgeConfig['middlewares']
  onAudit?: ProviderBridgeOpenOptions['onAudit']
  controller: AbortController
  dispose(): void
}

const DEFAULT_FAILOVER_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/** 服务端出口 UTF-16 孤立代理对清洗（防脏网页/日志导致上游 API 400 崩溃，docs/design/39 §3.5）。 */
function sanitizeSurrogates(text: string): string {
  let changed = false
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!
        i++
      } else {
        out += '\uFFFD'
        changed = true
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD'
      changed = true
    } else {
      out += text[i]!
    }
  }
  return changed ? out : text
}

function sanitizeJsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'string' ? sanitizeSurrogates(value) : value
}

export function createProviderBridge(options: {
  resolveSecret?: (name: string) => string | undefined
  fetch?: typeof fetch
  keepAliveMs?: number
  bridgeConfig?: BridgeConfig
} = {}): ProviderBridge {
  const routes = new Map<string, Route>()
  const groupRouter = new ProviderGroupRouter()
  let server: Server | undefined, starting: Promise<number> | undefined, closing: Promise<void> | undefined
  let generation = 0
  const resolveSecret = options.resolveSecret ?? defaultResolveSecret

  const supports: ProviderBridge['supports'] = (accept, upstream) =>
    (accept === 'anthropic-messages' && ['openai-chat', 'anthropic-messages', 'gemini'].includes(upstream)) ||
    (accept === 'openai-responses' && ['openai-chat', 'anthropic-messages', 'gemini'].includes(upstream))

  const json = (res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...extra })
    res.end(JSON.stringify(value, sanitizeJsonReplacer))
  }

  async function listen(): Promise<number> {
    if (closing) await closing
    if (starting) return starting
    server = createServer((req, res) => { void (async () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const match = /^\/r\/([^/]+)(\/.*)$/.exec(path), route = match && routes.get(match[1]!)
      if (!route) { json(res, 404, { error: { message: '路由不存在' } }); return }
      const anthropic = route.accept === 'anthropic-messages'
      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
      const valid = [bearer, req.headers['x-api-key']].some(supplied => typeof supplied === 'string' && Buffer.byteLength(supplied) === Buffer.byteLength(route.token) && timingSafeEqual(Buffer.from(supplied), Buffer.from(route.token)))
      const error = (status: number, message: string, streaming = false, retryAfter?: string) => {
        const e = { type: status === 401 ? 'authentication_error' : 'api_error', message, code: String(status) }
        const extra: Record<string, string> = retryAfter ? { 'retry-after': retryAfter } : {}
        if (streaming && !anthropic) {
          if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...extra })
          res.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: `resp_${randomUUID()}`, object: 'response', status: 'failed', output: [], error: e }, error: e }, sanitizeJsonReplacer)}\n\n`)
        } else if (res.headersSent) res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: e }, sanitizeJsonReplacer)}\n\n`)
        else json(res, status, anthropic ? { type: 'error', error: e } : { error: e }, extra)
      }
      if (!valid) { error(401, '桥接令牌无效'); return }
      if (!anthropic && req.method === 'GET' && match![2] === '/v1/models') { json(res, 200, { object: 'list', data: [{ id: route.model ?? '', object: 'model', owned_by: 'meshonal' }] }); return }
      const count = anthropic && match![2] === '/v1/messages/count_tokens'
      if (req.method !== 'POST' || !count && match![2] !== (anthropic ? '/v1/messages' : '/v1/responses')) { error(404, '接口不存在'); return }
      let body: Wire
      try {
        let raw = ''
        req.setEncoding('utf8')
        for await (const chunk of req) { raw += chunk.toString(); if (Buffer.byteLength(raw) > 32 * 1024 * 1024) throw new Error() }
        body = JSON.parse(raw)
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
      } catch { error(400, '请求 JSON 不合法或超过大小限制'); return }
      if (count) { json(res, 200, { input_tokens: estimateTokens(JSON.stringify({ system: body.system, messages: body.messages, tools: body.tools })) }); return }
      const streaming = body.stream === true
      const controller = new AbortController(), signal = AbortSignal.any([controller.signal, route.controller.signal])
      const disconnect = () => { if (!res.writableEnded) controller.abort() }
      res.once('close', disconnect)
      let timer: ReturnType<typeof setInterval> | undefined

      try {
        // Fail-Closed：启用了隐私脱敏但初始化失败，严禁裸发
        if (route.privacyInitError) {
          error(503, `隐私脱敏引擎不可用（Fail-Closed）：${route.privacyInitError}`, streaming)
          return
        }

        let mapped = mapRequest(body, anthropic)
        const requestedModel = route.model ?? body.model

        // 双向内存脱敏（请求出口）
        if (route.privacy) {
          let masked: { value: typeof mapped; findings: ReturnType<PrivacySession['maskString']>['findings']; blocked: boolean }
          try {
            masked = route.privacy.maskDeep(mapped)
          } catch (err) {
            error(503, `隐私脱敏执行失败（Fail-Closed）：${err instanceof Error ? err.message : String(err)}`, streaming)
            return
          }
          if (masked.findings.length) {
            const kinds = [...new Set(masked.findings.map((f) => f.kind))]
            route.onAudit?.({
              kind: 'masked',
              detail: { count: masked.findings.length, kinds, action: masked.blocked ? 'block' : 'mask', providerId: route.target.id },
            })
          }
          if (masked.blocked) {
            error(403, '请求包含被隐私策略禁止外发的敏感凭据（block）', streaming)
            return
          }
          mapped = masked.value
        }

        // 组装候选上游列表（单 provider 或合规多上游路由组）
        const candidates: ResolvedGroupCandidate[] = route.group
          ? groupRouter.planAttemptOrder(
              route.group.id,
              route.group.config,
              groupRouter.resolveCandidates(route.group.id, route.group.config, route.group.providers),
              { affinityKey: route.affinityKey },
            )
          : [{ key: route.target.id, providerId: route.target.id, provider: route.target, weight: 1, backupOnly: false }]

        if (!candidates.length) {
          error(502, '路由组没有可用的上游成员', streaming)
          return
        }

        const failoverCfg = route.group?.config.intraRequestFailover
        const maxAttempts = failoverCfg?.enabled ? Math.min(candidates.length, 1 + Math.max(0, failoverCfg.maxSwitches ?? 2)) : 1
        const failoverStatuses = new Set(failoverCfg?.retryOnStatus ?? [...DEFAULT_FAILOVER_STATUSES])

        let chosenCandidate: ResolvedGroupCandidate | undefined
        let chosenModel = requestedModel
        let upstreamResponse: Response | undefined
        let lastErrorStatus = 502
        let lastErrorMessage = '上游请求失败'
        let lastRetryAfter: string | undefined

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const cand = candidates[attempt]!
          const modelMap = route.middlewareConfig?.modelMap
          const rawModel = cand.modelOverride ?? requestedModel
          const effectiveModel = (modelMap && modelMap[rawModel]) || rawModel
          const key = cand.provider.apiKeyEnv ? resolveSecret(cand.provider.apiKeyEnv) : undefined
          if (cand.provider.apiKeyEnv && !key?.trim()) {
            lastErrorStatus = 401
            lastErrorMessage = `缺少密钥 ${cand.provider.apiKeyEnv}`
            if (attempt + 1 < maxAttempts) continue
            error(lastErrorStatus, lastErrorMessage, streaming)
            return
          }

          // 请求前中间件
          const middlewares: BridgeMiddleware[] = buildBridgeMiddlewares(route.middlewareConfig)
          const mwCtx: BridgeMiddlewareContext = {
            routeId: route.id,
            providerId: cand.providerId,
            model: effectiveModel,
            accept: route.accept,
            upstream: cand.provider.protocol,
          }
          let reqForUpstream = mapped
          for (const mw of middlewares) {
            if (!mw.onRequest) continue
            try {
              const resMw = mw.onRequest(reqForUpstream, mwCtx)
              if ('reject' in resMw) {
                error(resMw.reject.status, resMw.reject.message, streaming)
                return
              }
              reqForUpstream = resMw
            } catch (err) {
              if (mw.failClosed) {
                error(503, `中间件 ${mw.id} 失败：${err instanceof Error ? err.message : String(err)}`, streaming)
                return
              }
            }
          }

          const startedAt = Date.now()
          const protocol = cand.provider.protocol
          const isGemini = protocol === 'gemini'
          const isAnthropicUp = protocol === 'anthropic-messages'
          const url = isGemini ? geminiEndpoint(cand.provider, effectiveModel) : endpoint(cand.provider, isAnthropicUp ? 'anthropic-messages' : 'openai-chat')
          const reqHeaders = isGemini ? geminiHeaders(cand.provider, key) : headers(cand.provider, protocol, () => key)
          const payload = isGemini ? geminiUpstreamBody(reqForUpstream, route.effort) : upstreamBody(reqForUpstream, effectiveModel, isAnthropicUp, route.effort)

          let upstream: Response
          try {
            upstream = await (options.fetch ?? fetch)(url, {
              method: 'POST',
              headers: reqHeaders,
              body: JSON.stringify(payload, sanitizeJsonReplacer),
              signal,
              redirect: 'manual',
            })
          } catch (netErr) {
            if (signal.aborted) throw netErr
            lastErrorStatus = 502
            lastErrorMessage = `上游网络异常：${netErr instanceof Error ? netErr.message : String(netErr)}`
            groupRouter.recordFailure(cand, 30_000)
            if (attempt + 1 < maxAttempts) {
              const next = candidates[attempt + 1]!
              route.onAudit?.({ kind: 'failover', detail: { groupId: route.group?.id, from: cand.providerId, to: next.providerId, status: 502, reason: lastErrorMessage } })
              continue
            }
            error(502, lastErrorMessage, streaming)
            return
          }

          if (!upstream.ok) {
            let detail: string | undefined
            try { const raw = (await upstream.text()).slice(0, 8192); try { detail = upstreamMessage(JSON.parse(raw)) } catch { detail = raw.trim().slice(0, 300) || undefined } } catch {}
            if (detail && key) detail = detail.split(key).join('[REDACTED]')
            const after = retryAfterOf(upstream.headers)
            lastErrorStatus = upstream.status
            lastRetryAfter = after?.header
            lastErrorMessage = `上游返回 HTTP ${upstream.status}${after ? `（${after.text}）` : ''}${detail ? `：${detail}` : ''}`
            groupRouter.recordFailure(cand, after?.ms ?? 30_000)
            if (attempt + 1 < maxAttempts && failoverStatuses.has(upstream.status)) {
              const next = candidates[attempt + 1]!
              route.onAudit?.({ kind: 'failover', detail: { groupId: route.group?.id, from: cand.providerId, to: next.providerId, status: upstream.status, reason: lastErrorMessage } })
              continue
            }
            error(lastErrorStatus, lastErrorMessage, streaming, lastRetryAfter)
            return
          }

          chosenCandidate = cand
          chosenModel = effectiveModel
          upstreamResponse = upstream
          if (route.group) {
            groupRouter.recordSuccess(route.group.id, cand, Date.now() - startedAt, {
              affinityKey: route.affinityKey,
              cacheStickySec: route.group.config.cacheStickySec,
            })
          }
          break
        }

        if (!upstreamResponse || !chosenCandidate) {
          error(lastErrorStatus, lastErrorMessage, streaming, lastRetryAfter)
          return
        }

        if (streaming) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const send = (type: string, data: Wire) => { if (streaming) res.write(`event: ${type}\ndata: ${JSON.stringify(data, sanitizeJsonReplacer)}\n\n`) }
        const output = downstream(anthropic, chosenModel, mapped.custom, send, mapped.namespaces)
        output.start()
        if (streaming) timer = setInterval(() => { res.write(anthropic ? 'event: ping\ndata: {"type":"ping"}\n\n' : ': keep-alive\n\n') }, options.keepAliveMs ?? 15_000)

        const streamMiddlewares = buildBridgeMiddlewares(route.middlewareConfig)
        const mwCtx: BridgeMiddlewareContext = {
          routeId: route.id,
          providerId: chosenCandidate.providerId,
          model: chosenModel,
          accept: route.accept,
          upstream: chosenCandidate.provider.protocol,
        }
        const textUnmasker = route.privacy?.createStreamUnmasker()
        const thinkingUnmasker = route.privacy?.createStreamUnmasker()
        const argUnmaskers = new Map<number, ReturnType<PrivacySession['createStreamUnmasker']>>()

        const emitWithUnmask = (ev: StreamEvent) => {
          if (route.privacy) {
            if (ev.type === 'text' && textUnmasker) {
              const restored = textUnmasker.push(ev.text)
              if (restored) output.event({ type: 'text', text: restored })
              return
            }
            if (ev.type === 'thinking' && thinkingUnmasker) {
              const restored = thinkingUnmasker.push(ev.text)
              if (restored) output.event({ type: 'thinking', text: restored })
              return
            }
            if (ev.type === 'arguments') {
              let um = argUnmaskers.get(ev.index)
              if (!um) { um = route.privacy.createStreamUnmasker(true); argUnmaskers.set(ev.index, um) }
              const restored = um.push(ev.text)
              if (restored) output.event({ type: 'arguments', index: ev.index, text: restored })
              return
            }
            if (ev.type === 'finish') {
              const tTail = textUnmasker?.flush()
              if (tTail) output.event({ type: 'text', text: tTail })
              const thTail = thinkingUnmasker?.flush()
              if (thTail) output.event({ type: 'thinking', text: thTail })
              for (const [idx, um] of argUnmaskers) {
                const aTail = um.flush()
                if (aTail) output.event({ type: 'arguments', index: idx, text: aTail })
              }
            }
          }
          output.event(ev)
        }

        const sourceEvents = chosenCandidate.provider.protocol === 'gemini'
          ? geminiUpstreamEvents(upstreamResponse)
          : upstreamEvents(upstreamResponse, chosenCandidate.provider.protocol === 'anthropic-messages')

        try {
          for await (const rawEvent of sourceEvents) {
            let events: StreamEvent[] = [rawEvent]
            for (const mw of streamMiddlewares) {
              if (!mw.onEvent) continue
              const next: StreamEvent[] = []
              for (const item of events) {
                if (item.type === 'finish' && mw.flush) next.push(...mw.flush())
                const resEv = mw.onEvent(item, mwCtx)
                if (resEv === null) continue
                if (Array.isArray(resEv)) next.push(...resEv)
                else next.push(resEv)
              }
              events = next
            }
            for (const ev of events) emitWithUnmask(ev)
          }
        } catch (streamErr) {
          if (streamErr instanceof LoopAbortError) {
            route.onAudit?.({ kind: 'loop_aborted', detail: { providerId: chosenCandidate.providerId, model: chosenModel, repeatedChars: streamErr.repeatedChars } })
            output.event({ type: 'error', message: streamErr.message })
          } else {
            throw streamErr
          }
        }

        const value = output.finish()
        if (streaming) res.end(); else json(res, 200, value)
      } catch (failure) {
        const message = failure instanceof Error && (failure.message.startsWith('上游') || failure instanceof PrivacyMaskError) ? failure.message : '上游请求失败或响应流中断'
        if (!res.destroyed) error(signal.aborted ? 499 : 502, signal.aborted ? '桥接请求已取消' : message, streaming)
      } finally { if (timer) clearInterval(timer); controller.abort(); res.off('close', disconnect) }
    })().catch(() => { if (!res.headersSent) json(res, 500, { error: { message: '协议桥请求处理失败' } }); else res.end() }) })
    const instance = server
    starting = new Promise<number>((resolve, reject) => {
      instance.once('error', reject)
      instance.listen(0, '127.0.0.1', () => { instance.off('error', reject); instance.unref(); resolve((instance.address() as { port: number }).port) })
    }).catch(error => { starting = undefined; server = undefined; throw error })
    return starting
  }

  return {
    supports,
    async open(target, accept, opts = {}) {
      const passthrough = accept === target.protocol && Boolean(opts.group || opts.privacy?.enabled || options.bridgeConfig?.privacy?.enabled || opts.middlewares?.length || options.bridgeConfig?.middlewares)
      if (!opts.group && !passthrough && !supports(accept, target.protocol)) throw new Error(`协议桥不支持 ${accept} ← ${target.protocol}`)
      opts.signal?.throwIfAborted()
      const openedGeneration = generation
      const port = await listen()
      if (generation !== openedGeneration) throw new Error('协议桥在打开路由时已关闭')
      const id = randomUUID(), token = randomBytes(32).toString('hex'), controller = new AbortController()
      const privacyCfg = opts.privacy ?? options.bridgeConfig?.privacy
      let privacy: PrivacySession | undefined
      let privacyInitError: string | undefined
      if (privacyCfg?.enabled) {
        try {
          privacy = new PrivacySession(privacyCfg)
        } catch (err) {
          privacyInitError = err instanceof Error ? err.message : String(err)
        }
      }
      const dispose = () => {
        routes.delete(id)
        privacy?.clear()
        controller.abort()
        opts.signal?.removeEventListener('abort', dispose)
      }
      opts.signal?.addEventListener('abort', dispose, { once: true })
      routes.set(id, {
        id,
        target,
        accept,
        token,
        model: opts.model,
        effort: opts.effort,
        affinityKey: opts.affinityKey,
        privacy,
        privacyInitError,
        group: opts.group,
        middlewareConfig: options.bridgeConfig?.middlewares,
        onAudit: opts.onAudit,
        controller,
        dispose,
      })
      if (opts.signal?.aborted) { dispose(); opts.signal.throwIfAborted() }
      return {
        provider: { id: target.id, protocol: accept, baseURL: `http://127.0.0.1:${port}/r/${id}${accept === 'openai-responses' ? '/v1' : ''}`, apiKeyEnv: 'MESHONAL_BRIDGE_TOKEN' },
        env: { ...(target.apiKeyEnv && target.apiKeyEnv !== 'MESHONAL_BRIDGE_TOKEN' ? { [target.apiKeyEnv]: '' } : {}), MESHONAL_BRIDGE_TOKEN: token, NO_PROXY: [process.env.NO_PROXY, '127.0.0.1,localhost'].filter(Boolean).join(','), no_proxy: [process.env.no_proxy, '127.0.0.1,localhost'].filter(Boolean).join(',') },
        close: async () => { dispose() },
      }
    },
    async close() {
      if (closing) return closing
      generation++
      closing = (async () => {
        await starting?.catch(() => {})
        for (const route of routes.values()) route.dispose()
        const instance = server; server = undefined; starting = undefined
        if (instance) await new Promise<void>((resolve, reject) => { instance.close(error => error ? reject(error) : resolve()); instance.closeAllConnections() })
      })()
      try { await closing } finally { closing = undefined }
    },
  }
}
