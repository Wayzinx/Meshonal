import { join } from 'node:path'
import type { InputSpec, MeshonalConfig } from '../types.js'
import { estimateTokens } from '../util/tokens.js'
import { matchGlob } from '../util/glob.js'

export interface PromptInput { path: string; version?: number; text: string; isFinal: boolean; finalSlot?: string }
export interface InputDecision { input: PromptInput; tokens: number; inline: boolean; reason?: string }

export function inlineLimits(config: MeshonalConfig): { maxTokens: number; maxFileTokens: number } {
  return { maxTokens: config.contextInline?.maxTokens ?? 12_000, maxFileTokens: config.contextInline?.maxFileTokens ?? 3_000 }
}

/**
 * 每份输入附全文还是只进清单：声明 inline: false 的只进清单；inline: true 的在硬上限内照附；
 * 没声明的只附小文件，大文件给路径让 agent 按需读——真实运行里附了全文的产物约三成会被同一会话整份再读一遍（docs/design/07）。
 */
export function decideInputs(inputs: PromptInput[], specs: InputSpec[], limits: { room: number; maxTokens: number; maxFileTokens: number }): InputDecision[] {
  let room = limits.room
  let auto = limits.maxTokens
  return inputs.map((input) => {
    const tokens = estimateTokens(input.text)
    const declared = specs.filter((spec) => spec.inline !== undefined && matchGlob(spec.path, input.path))
    if (declared.some((spec) => spec.inline === false)) return { input, tokens, inline: false, reason: '声明为按需读取，只给路径' }
    const forced = declared.length > 0
    if (tokens > room) return { input, tokens, inline: false, reason: '超出上下文预算，只给路径' }
    if (!forced && tokens > limits.maxFileTokens) return { input, tokens, inline: false, reason: '体积超过自动内联上限，只给路径' }
    if (!forced && tokens > auto) return { input, tokens, inline: false, reason: '超出自动内联额度，只给路径' }
    room -= tokens
    if (!forced) auto -= tokens
    return { input, tokens, inline: true }
  })
}

export function inputLabel(input: PromptInput): string {
  if (input.isFinal) return `v${input.version} 最终版${input.finalSlot ? `·${input.finalSlot}` : ''}`
  return input.version === undefined ? '最新' : `v${input.version}`
}

/** 本机给冻结路径，远端给对应的相对路径；两者都指向已校验的版本。 */
export function manifestLine(inputDir: string, decision: InputDecision): string {
  const outline = outlineOf(decision.input)
  return `- ${join(inputDir, decision.input.path)}（${inputLabel(decision.input)}，约 ${decision.tokens} token）${outline ? `：${outline}` : ''}`
}

function outlineOf(input: PromptInput): string {
  if (/\.json$/i.test(input.path)) {
    try {
      const value: unknown = JSON.parse(input.text)
      if (Array.isArray(value)) return `JSON 数组，${value.length} 项`
      if (value && typeof value === 'object') {
        const keys = Object.keys(value)
        return `JSON 字段：${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ' …' : ''}`
      }
    } catch { /* 内容不是合法 JSON 时按文本取首行 */ }
  }
  const lines = input.text.split(/\r?\n/)
  const line = lines.find((row) => /^#{1,3}\s/.test(row)) ?? lines.find((row) => row.trim()) ?? ''
  const excerpt = [...line.replace(/^#+\s*/, '').trim()].slice(0, 60).join('')
  // 短单行文件的摘要就是全文，按需项只保留版本和路径。
  return excerpt === input.text.trim() ? '' : excerpt
}
