import type { HarnessEvent, HarnessRequest } from '@meshonal/core'
import {
  createClaudeCodeParser, createCodexParser, createCursorAgentParser, createDshParser, createGeminiCliParser,
  createKimiCliParser, createOpenCodeParser, createPiParser, createQwenCodeParser, deviceStreamCommand, dshProvider,
} from '@meshonal/harness'
import { codexExecArgs, workerDirectories } from './worker-harness.js'
import type { AgentRunInput } from './worker-agents.js'

const parsers = {
  'claude-code': createClaudeCodeParser, codex: createCodexParser, trae: createCodexParser, dsh: createDshParser,
  'gemini-cli': createGeminiCliParser, 'cursor-agent': createCursorAgentParser, 'qwen-code': createQwenCodeParser,
  'kimi-cli': createKimiCliParser, opencode: createOpenCodeParser, pi: createPiParser,
}

export function builtinParser(id: string, emit: (event: HarnessEvent) => void) {
  if (!Object.hasOwn(parsers, id)) throw new Error(`${id} 没有内置设备执行器`)
  return parsers[id as keyof typeof parsers](emit)
}

type Invocation = { args: string[]; stdin?: string; cleanup?: () => Promise<void> }

export async function builtinInvocation(id: string, input: AgentRunInput, env: NodeJS.ProcessEnv): Promise<Invocation> {
  const { model, sessionId, systemAppend, effort, readOnly } = input
  if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error(`未知思考档位：${effort}`)
  if (effort && !['claude-code', 'codex', 'trae', 'dsh', 'pi'].includes(id)) throw new Error(`${id} 不支持指定思考档位`)
  const req: HarnessRequest = { ...input, effort: effort as HarnessRequest['effort'] }
  const prompt = systemAppend ? `${systemAppend}\n\n${input.prompt}` : input.prompt
  switch (id) {
    case 'codex': case 'trae': {
      const { operatorConfig } = await workerDirectories(req.cwd)
      if (id === 'codex' && sessionId) throw new Error('设备 Codex 使用临时沙箱会话，不支持续接')
      const args = id === 'codex' ? codexExecArgs({ readOnly, model }, operatorConfig).slice(0, -1)
        : ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"', ...(model ? ['-m', model] : [])]
      args.push('--json', ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []), ...(sessionId ? ['resume', sessionId] : []), '-')
      return { args, stdin: prompt }
    }
    case 'dsh': {
      const patch = model || effort || env.DEEPSEEK_API_KEY ? await dshProvider.prepare({ ...req,
        env: env.DEEPSEEK_API_KEY ? { DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY } : {} }) : undefined
      return { args: ['--profile', 'headless', ...patch?.args ?? [], '--json', ...(sessionId ? ['--session-id', sessionId] : []), '-'], stdin: prompt, cleanup: patch?.cleanup }
    }
    case 'pi': return { args: ['-p', '--mode', 'json', ...(model ? ['--model', model] : []), ...(effort ? ['--thinking', effort] : []),
      ...(sessionId ? ['--session', sessionId] : []), ...(systemAppend ? ['--append-system-prompt', systemAppend] : [])], stdin: req.prompt }
    case 'claude-code': return { args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--setting-sources', env.MESHONAL_CLAUDE_SETTING_SOURCES ?? 'project,local',
      ...(readOnly ? ['--tools', 'Read,Grep,Glob'] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
      ...(sessionId ? ['--resume', sessionId] : []), ...(systemAppend ? ['--append-system-prompt', systemAppend] : [])], stdin: req.prompt }
    case 'gemini-cli': case 'cursor-agent': case 'qwen-code': case 'kimi-cli': case 'opencode': {
      const command = deviceStreamCommand(id, req)
      if (sessionId) command.args.splice(id === 'opencode' ? 1 : 0, 0, id === 'opencode' || id === 'kimi-cli' ? '--session' : '--resume', sessionId)
      return command
    }
    default: throw new Error(`${id} 没有内置设备执行器`)
  }
}
