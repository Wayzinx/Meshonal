import { describe, expect, it } from 'vitest'
import type { NodeDetail } from '@meshonal/core'
import { buildSessionInspectorModel, parseInlineEditDiff, parseSubagentCall, parseTerminalCommand } from './session-inspector-model'
import type { SessionAttempt } from './session-turns'

describe('Session Inspector 解析模型', () => {
  it('把 Edit / Write 工具调用解析成结构化增删行 Diff', () => {
    const edit = parseInlineEditDiff(
      'Edit',
      JSON.stringify({ file_path: 'src/app.ts', old_string: 'const a = 1\nconst b = 2', new_string: 'const a = 1\nconst b = 3\nconst c = 4' }),
    )
    expect(edit).not.toBeNull()
    expect(edit!.filePath).toBe('src/app.ts')
    expect(edit!.del).toBe(2)
    expect(edit!.add).toBe(3)
    expect(edit!.lines.some((l) => l.kind === 'add' && l.text === 'const c = 4')).toBe(true)

    const write = parseInlineEditDiff('Write', JSON.stringify({ path: 'README.md', content: '# Hi\nBody' }))
    expect(write).toMatchObject({ filePath: 'README.md', mode: 'write', add: 2, del: 0 })
  })

  it('提取终端命令、工作目录与退出码，并识别子 Agent 派发与媒体/预览', () => {
    const cmd = parseTerminalCommand('Bash', JSON.stringify({ command: 'npm test', cwd: 'packages/web' }), 'FAIL\nexit code: 1')
    expect(cmd).toEqual({ command: 'npm test', cwd: 'packages/web', exitCode: 1 })

    const sub = parseSubagentCall(
      'invoke_subagent',
      JSON.stringify({ Role: 'UI Reviewer', Prompt: '检查卡片对齐', Model: 'claude-code' }),
      JSON.stringify({ runId: 'run-sub-1', summary: '已核对完成' }),
      { id: 'c1', ok: true, running: false, ms: 4200, ts: '2026-12-09T10:00:00Z' },
    )
    expect(sub).toMatchObject({
      role: 'UI Reviewer',
      harness: 'claude-code',
      targetRunId: 'run-sub-1',
      status: 'succeeded',
    })

    const codexSub = parseSubagentCall(
      'spawn_agent',
      '/root/evidence_audit',
      JSON.stringify({ requests: 24, inputTokens: 3436512, cachedTokens: 3145600, outputTokens: 9844, peakContextTokens: 162695, depth: 1 }),
      { id: 'c2', ok: true, running: false, ts: '2026-12-09T10:01:00Z' },
    )
    expect(codexSub).toMatchObject({
      title: 'evidence audit',
      role: '子代理 · L1',
      prompt: '/root/evidence_audit',
      status: 'succeeded',
    })
    expect(codexSub?.summary).toContain('24 次请求')
    expect(codexSub?.summary).toContain('峰值上下文')

    const detail = {
      state: { nodeId: 'dev', status: 'running', attempts: 1 },
      kind: 'agent',
      title: '开发节点',
      inputs: [],
      outputs: [
        { path: 'evidence/ui-home.png', version: 2, kind: 'evidence' },
        { path: 'reports/summary.md', version: 1, kind: 'report' },
      ],
      context: { snapshots: [], compactions: [] },
      events: [],
    } as unknown as NodeDetail

    const attempts: SessionAttempt[] = [
      {
        attempt: 1,
        status: 'running',
        items: [
          {
            kind: 'work',
            id: 'w1',
            summary: '运行命令',
            headline: '运行命令',
            running: false,
            failedCount: 1,
            steps: [
              {
                kind: 'tool',
                tool: {
                  id: 't1',
                  tool: 'Bash',
                  input: JSON.stringify({ command: 'npx vitest run' }),
                  output: 'exit code 1',
                  ok: false,
                  ms: 920,
                  seqStart: 1,
                  ts: '2026-12-09T10:00:00Z',
                  running: false,
                },
              },
              {
                kind: 'tool',
                tool: {
                  id: 't2',
                  tool: 'browser_open',
                  input: JSON.stringify({ url: 'http://127.0.0.1:5173/' }),
                  output: 'opened',
                  ok: true,
                  seqStart: 2,
                  ts: '2026-12-09T10:00:02Z',
                  running: false,
                },
              },
            ],
          },
        ],
        toolCount: 2,
        thoughtCount: 0,
        replyCount: 0,
      },
    ]

    const model = buildSessionInspectorModel({
      runId: 'run-1',
      nodeId: 'dev',
      detail,
      attempts,
      delivery: {
        runId: 'run-1',
        repo: 'app',
        branch: 'meshonal/run-1/integration',
        path: 'worktrees/run-1',
        defaultBranch: 'main',
        merged: false,
        files: 3,
        entries: ['index.html'],
      },
    })

    expect(model.commands).toHaveLength(1)
    expect(model.failedCommands).toBe(1)
    expect(model.media.map((m) => m.path)).toEqual(['evidence/ui-home.png'])
    expect(model.browserTargets).toHaveLength(2)
    expect(model.browserTargets[0]!.kind).toBe('delivery')
    expect(model.browserTargets[1]!.embeddable).toBe(true)
  })
})
