import type { HarnessRequest } from '@meshonal/core'
import { AGENT_SETUP } from '@meshonal/core/agent-setup'
import { promptWithInstructions } from './parse.js'

export const antigravityCommands = [['agy', 'acp'], ['antigravity-acp']] as const
// 已有 ACP 预设而没有同厂 CLI 执行器：只认设备上的真实命令，不把 npx 当成已安装。
export const optionalDeviceAcp = {
  hermes: { name: 'Hermes Agent', command: ['hermes-acp'] }, openclaw: { name: 'OpenClaw', command: ['openclaw', 'acp'] },
  goose: { name: 'Goose', command: ['goose', 'acp'] }, copilot: { name: 'GitHub Copilot', command: ['copilot', '--acp'] },
} satisfies Record<string, { name: string; command: [string, ...string[]] }>
export const deviceLinkHarnesses = Object.freeze(['auto', ...Object.keys(AGENT_SETUP), ...Object.keys(optionalDeviceAcp)])
export function optionalAcp(id: string) {
  return Object.hasOwn(optionalDeviceAcp, id) ? optionalDeviceAcp[id as keyof typeof optionalDeviceAcp] : undefined
}
export const dshAppBin = process.platform === 'darwin' ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' : undefined

export type StreamCliId = 'gemini-cli' | 'cursor-agent' | 'qwen-code' | 'kimi-cli' | 'opencode'

export function deviceStreamCommand(id: StreamCliId, req: HarnessRequest): { args: string[]; stdin?: string } {
  const prompt = promptWithInstructions(req)
  const model = req.model && !req.provider ? ['--model', req.model] : []
  switch (id) {
    case 'gemini-cli': return { args: ['-p', prompt, '--output-format', 'stream-json', '--yolo', ...model] }
    case 'cursor-agent': return { args: ['-p', '--output-format', 'stream-json', ...model], stdin: prompt }
    case 'qwen-code': return { args: ['-p', prompt, '--output-format', 'stream-json', ...model] }
    case 'kimi-cli': return { args: ['--print', '-p', prompt, '--output-format=stream-json', ...model] }
    case 'opencode': return { args: ['run', '--format', 'json', ...model, '--', prompt] }
  }
}
