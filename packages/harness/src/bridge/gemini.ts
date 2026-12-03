import type { Effort, ProviderConfig } from '@meshonal/core'
import type { BridgeRequest, StreamEvent, Wire } from './wire.js'
import { upstreamMessage } from './upstream.js'

/** 构造 Gemini `streamGenerateContent?alt=sse` 上游地址。 */
export function geminiEndpoint(config: ProviderConfig, model: string): URL {
  const base = (config.baseURL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')
  const url = new URL(`${base}/models/${encodeURIComponent(model)}:streamGenerateContent`)
  url.searchParams.set('alt', 'sse')
  return url
}

export function geminiHeaders(config: ProviderConfig, apiKey?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(config.headers ?? {}),
    ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
  }
}

/** 将协议桥统一内部请求翻译为 Gemini GenerateContent 请求体。 */
export function geminiUpstreamBody(req: BridgeRequest, effort?: Effort): Wire {
  const systemText = req.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n\n')
    .trim()

  const contents: Wire[] = []
  const toolNameByCallId = new Map<string, string>()

  for (const m of req.messages.filter((item) => item.role !== 'system')) {
    if (m.role === 'tool') {
      const name = toolNameByCallId.get(m.tool_call_id) ?? 'tool'
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name, response: { output: text } } }],
      })
      continue
    }
    const parts: Wire[] = []
    if (typeof m.content === 'string' && m.content) {
      parts.push({ text: m.content })
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text' && p.text) parts.push({ text: p.text })
      }
    }
    for (const call of m.tool_calls ?? []) {
      const name = call.function?.name ?? 'tool'
      if (call.id) toolNameByCallId.set(call.id, name)
      let args: Wire = {}
      try { args = JSON.parse(call.function?.arguments || '{}') } catch {}
      parts.push({ functionCall: { name, args } })
    }
    if (!parts.length) continue
    const role = m.role === 'assistant' ? 'model' : 'user'
    if (contents.at(-1)?.role === role) contents.at(-1)!.parts.push(...parts)
    else contents.push({ role, parts })
  }

  const generationConfig: Wire = {}
  if (req.options.temperature !== undefined) generationConfig.temperature = req.options.temperature
  if (req.options.top_p !== undefined) generationConfig.topP = req.options.top_p
  if (req.options.max_tokens !== undefined) generationConfig.maxOutputTokens = req.options.max_tokens
  if (req.options.stop !== undefined) generationConfig.stopSequences = Array.isArray(req.options.stop) ? req.options.stop : [req.options.stop]
  if (effort) {
    const budgetMap: Record<Effort, number> = { low: 1024, medium: 4096, high: 8192, xhigh: 12288, max: 16384 }
    generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: budgetMap[effort] ?? 4096 }
  }

  const functionDeclarations = req.tools.map((t) => ({
    name: t.function.name,
    description: t.function.description ?? '',
    parameters: t.function.parameters,
  }))

  return {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    ...(functionDeclarations.length ? { tools: [{ functionDeclarations }] } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  }
}

/** 解析 Gemini `alt=sse` 流并映射为协议桥统一 StreamEvent（含 thought、functionCall、usageMetadata）。 */
export async function* geminiUpstreamEvents(response: Response): AsyncGenerator<StreamEvent> {
  if (!response.body) {
    yield { type: 'error', message: '上游 Gemini 没有响应流' }
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let toolIndex = 0
  let sawTool = false
  let reason: 'end_turn' | 'tool_use' | 'max_tokens' = 'end_turn'

  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n')
      let end: number
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data || data === '[DONE]') continue
        const v: Wire = JSON.parse(data)
        if (v.error) {
          yield { type: 'error', message: `上游流返回错误：${upstreamMessage(v) ?? '未知错误'}` }
          return
        }
        const cand = v.candidates?.[0]
        for (const part of cand?.content?.parts ?? []) {
          if (part.thought && typeof part.text === 'string' && part.text) {
            yield { type: 'thinking', text: part.text }
          } else if (typeof part.text === 'string' && part.text) {
            yield { type: 'text', text: part.text }
          } else if (part.functionCall) {
            sawTool = true
            const idx = toolIndex++
            const id = `call_gem_${idx}`
            yield { type: 'tool', index: idx, id, name: part.functionCall.name }
            yield { type: 'arguments', index: idx, text: JSON.stringify(part.functionCall.args ?? {}) }
          }
        }
        if (cand?.finishReason === 'MAX_TOKENS') reason = 'max_tokens'
        if (v.usageMetadata) {
          yield {
            type: 'usage',
            input: v.usageMetadata.promptTokenCount ?? 0,
            output: v.usageMetadata.candidatesTokenCount ?? 0,
            cached: v.usageMetadata.cachedContentTokenCount ?? 0,
            reasoning: v.usageMetadata.thoughtsTokenCount ?? 0,
          }
        }
      }
      if (done) break
    }
    yield { type: 'finish', reason: sawTool ? 'tool_use' : reason }
  } catch (error) {
    yield { type: 'error', message: error instanceof Error && error.message.startsWith('上游') ? error.message : '上游 Gemini 响应流中断' }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
