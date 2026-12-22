import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentProfile, HarnessAdapter } from '../types.js'
import { agent, defineWorkflow, script } from '../dsl.js'
import { initProject } from '../store/project.js'
import { evalSkillTrigger, runSkillEval } from './skill-eval.js'
import { runNodeSandboxEval } from './node-replay.js'
import { benchConfig, runWorkflowBenchmark } from './workflow-bench.js'

async function removeWritable(dir: string): Promise<void> {
  try {
    await chmod(dir, 0o755)
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await removeWritable(full)
      else await chmod(full, 0o644).catch(() => {})
    }
  } catch { /* ignore */ }
}

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (dir) => {
    await removeWritable(dir)
    await rm(dir, { recursive: true, force: true })
  }))
})

describe('P1：Skill 触发与配对效果增益评测', () => {
  it('评测触发正/负例精确率与召回率，并对比有无 Skill 的配对增益', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-skill-eval-test-'))
    roots.push(root)
    const stores = await initProject(root, { name: 'skill-test' })
    const skillDir = join(stores.paths.skills, 'sql-guard')
    await mkdir(join(skillDir, 'evals'), { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: sql-guard\ndescription: 只读 SQL 安全审计与 LIMIT 保护规范\nkeywords: [SQL, LIMIT, 只读查询]\n---\n查询必须包含 LIMIT。\n',
      'utf8',
    )

    // 1) 触发评测
    const triggerReport = await evalSkillTrigger(
      { name: 'sql-guard', description: '只读 SQL 安全审计与 LIMIT 保护规范', keywords: ['SQL', 'LIMIT', '只读查询'], body: '' },
      [
        { id: 't1', query: '帮我写一条只读查询 SQL 并检查 LIMIT', shouldTrigger: true },
        { id: 't2', query: '应用 sql-guard 审查这个查询', shouldTrigger: true },
        { id: 't3', query: '帮我把按钮颜色改成蓝色', shouldTrigger: false },
      ],
    )
    expect(triggerReport.accuracy).toBe(1)
    expect(triggerReport.falseTriggerRate).toBe(0)
    expect(triggerReport.f1).toBe(1)

    // 2) 配对效果评测：挂载技能时输出带 LIMIT，未挂载时漏掉 LIMIT
    const mockHarness: HarnessAdapter = {
      id: 'mock',
      displayName: 'mock',
      available: async () => ({ ok: true }),
      run: async (req) => {
        const withSkill = req.env?.MESHONAL_EVAL_WITH_SKILL === '1'
        return {
          ok: true,
          finalText: withSkill ? 'SELECT id FROM orders LIMIT 200;' : 'SELECT id FROM orders;',
          usage: { inputTokens: withSkill ? 140 : 100, outputTokens: 30 },
        }
      },
    }

    const cases = [1, 2, 3].map((i) => ({
      id: `sql-${i}`,
      title: `SQL 用例 ${i}`,
      input: { prompt: `生成第 ${i} 条订单查询` },
      grader: { deterministic: [{ kind: 'includes' as const, value: 'LIMIT' }] },
    }))
    const report = await runSkillEval(
      { stores, profiles: { dev: { role: 'dev', title: 'dev', description: '', instructions: '', harness: { harness: 'mock' }, skills: ['sql-guard'], writeScope: ['**'] } }, harnesses: { mock: mockHarness }, knowledge: [] },
      { skillName: 'sql-guard', mode: 'with_vs_without', cases, repeats: 2 },
    )
    expect(report.isolation).toBe('simulated')
    expect(report.baselineRun!.summary.passAt1.rate).toBe(0)
    expect(report.candidateRun!.summary.passAt1.rate).toBe(1)
    expect(report.candidateRun!.summary.passPowK.rate).toBe(1)
    expect(report.verdict).toBe('better')
    expect(report.gain!.passAt1Delta).toBe(1)
  })
})

describe('P1：写型/生产型单节点沙箱回放', () => {
  it('在隔离临时目录回放 dev 写代码节点，跑真实命令单测且不污染真实项目目录', async () => {
    const root = await mkdtemp(join(tmpdir(), 'meshonal-node-replay-test-'))
    roots.push(root)
    const stores = await initProject(root, { name: 'node-replay' })
    const fixtureFile = join(root, 'sentinel.txt')
    await writeFile(fixtureFile, 'ORIGINAL', 'utf8')

    const mockHarness: HarnessAdapter = {
      id: 'mock',
      displayName: 'mock',
      available: async () => ({ ok: true }),
      run: async (req) => {
        const isCand = req.env?.MESHONAL_EVAL_VARIANT === 'prompt-v2'
        const target = join(req.cwd, 'math.mjs')
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, isCand ? 'export const add = (a, b) => a + b\n' : 'export const add = (a, b) => a - b\n', 'utf8')
        return { ok: true, finalText: isCand ? '已修复 add' : '旧实现', usage: { inputTokens: 120, outputTokens: 40 } }
      },
    }

    const cases = [1, 2, 3].map((i) => ({
      id: `dev-add-${i}`,
      title: `实现加法 ${i}`,
      input: { prompt: `实现 add 函数（用例 ${i}）` },
      frozenFiles: { 'math.mjs': 'export const add = () => 0\n' },
      grader: {
        deterministic: [
          { kind: 'field_assert' as const, path: 'changedFiles', op: 'includes' as const, value: 'math.mjs' },
          { kind: 'command' as const, command: 'node -e "import(\'./math.mjs\').then(m => { if (m.add(2,3) !== 5) process.exit(1) })"' },
        ],
        trajectory: [{ kind: 'max_tool_errors' as const, max: 0 }],
      },
    }))

    const report = await runNodeSandboxEval(
      { stores, profiles: { dev: { role: 'dev', title: 'dev', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] } }, harnesses: { mock: mockHarness }, knowledge: [] },
      {
        targetId: 'delivery/dev',
        role: 'dev',
        cases,
        candidate: { id: 'prompt-v2', label: '开发提示词 v2' },
        repeats: 2,
      },
    )

    expect(report.isolation).toBe('simulated')
    expect(report.baselineRun.summary.passAt1.rate).toBe(0)
    expect(report.candidateRun.summary.passAt1.rate).toBe(1)
    expect(report.candidateRun.summary.passPowK.rate).toBe(1)
    expect(report.comparison.verdict).toBe('better')
    // 真实项目目录不受任何污染
    expect(await readFile(fixtureFile, 'utf8')).toBe('ORIGINAL')
  })
})

describe('P2：端到端 Multi-Agent Workflow 基准评测', () => {
  it('在独立隔离项目里完整运行 DAG 引擎并输出交付率、Pass^k 与轨迹指标', async () => {
    const wf = defineWorkflow({
      id: 'tiny-delivery',
      title: '微型交付线',
      version: '1',
      stages: [{ id: 'dev', title: '实现' }, { id: 'verify', title: '验证' }],
      nodes: [
        agent({ id: 'dev', title: '编码', stage: 'dev', role: 'dev', needs: [], outputs: [{ path: 'code/out.md', kind: 'code-change' }], prompt: '写出 hello.txt' }),
        script({
          id: 'check', title: '校验', stage: 'verify', needs: ['dev'],
          run: async (ctx) => {
            const text = await readFile(join(ctx.projectDir, 'hello.txt'), 'utf8')
            if (!text.includes('WORLD')) throw new Error('missing WORLD')
            return { summary: 'ok', data: { total: 1, failures: [] } }
          },
        }),
      ],
    })
    const profiles: Record<string, AgentProfile> = {
      dev: { role: 'dev', title: 'dev', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] },
    }
    const mockHarness: HarnessAdapter = {
      id: 'mock',
      displayName: 'mock',
      capabilities: { usage: true },
      available: async () => ({ ok: true }),
      run: async (req, onEvent) => {
        await writeFile(join(req.cwd, 'hello.txt'), 'HELLO WORLD\n', 'utf8')
        const out = join(req.env!.MESHONAL_WORKSPACE!, 'code/out.md')
        await mkdir(dirname(out), { recursive: true })
        await writeFile(out, 'done', 'utf8')
        const usage = { inputTokens: 100, outputTokens: 50, costUsd: 0.001 }
        onEvent?.({ type: 'usage', usage })
        return { ok: true, finalText: 'done', usage }
      },
    }

    const report = await runWorkflowBenchmark({
      workflow: wf,
      profiles,
      harnesses: { mock: mockHarness },
      repeats: 2,
      cases: [
        {
          id: 'wf-1',
          title: '微型交付任务',
          tags: ['p0'],
          input: { title: '生成 hello.txt', prd: '写出 HELLO WORLD', outputPath: 'code/out.md' },
          grader: {
            deterministic: [
              { kind: 'field_assert', path: 'runStatus', op: 'equals', value: 'succeeded' },
              { kind: 'includes', value: 'done' },
              { kind: 'command', command: 'node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'hello.txt\',\'utf8\').includes(\'WORLD\')) process.exit(1)"' },
            ],
            trajectory: [{ kind: 'no_bottlenecks', kinds: ['hollow_execution', 'guard_violation'] }],
          },
        },
      ],
    })

    expect(report.workflowMetrics.deliveryPassAt1).toBe(1)
    expect(report.workflowMetrics.deliveryPassPowK).toBe(1)
    expect(report.workflowMetrics.hollowRate).toBe(0)
    expect(report.workflowMetrics.avgTokens).toBe(150)
  })
})

it('同一批用例换一组配置再跑即可 A/B：默认大输入只进清单，contextInline 调大后附全文，两组的 recipe 不同', async () => {
  const prompts: string[] = []
  const workflow = defineWorkflow({ id: 'inline-ab', title: '内联 A/B', version: '1', stages: [], nodes: [
    agent({ id: 'dev', title: '编码', role: 'dev', inputs: [{ path: 'inputs/prd.md' }], prompt: '按需求实现' }),
  ] })
  const profiles: Record<string, AgentProfile> = { dev: { role: 'dev', title: 'dev', description: '', instructions: '', harness: { harness: 'mock' }, skills: [], writeScope: ['**'] } }
  const mock: HarnessAdapter = { id: 'mock', displayName: 'mock', available: async () => ({ ok: true }), run: async (req) => { prompts.push(req.prompt); return { ok: true, finalText: 'done' } } }
  const prd = `# 大需求\n${'需'.repeat(5000)}`
  const cases = [{ id: 'ab-1', title: '大需求', input: { title: '大需求', prd }, grader: { deterministic: [{ kind: 'field_assert' as const, path: 'runStatus', op: 'equals' as const, value: 'succeeded' }] } }]
  const baseline = await runWorkflowBenchmark({ workflow, profiles, harnesses: { mock }, cases })
  const greedy = await runWorkflowBenchmark({ workflow, profiles, harnesses: { mock }, cases, config: { contextInline: { maxTokens: 1_000_000, maxFileTokens: 1_000_000 } } })
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).not.toContain('需'.repeat(5000))
  expect(prompts[0]).toMatch(/inputs\/prd\.md（v1，约 \d+ token）：大需求/)
  expect(prompts[1]).toContain('需'.repeat(5000))
  expect(baseline.workflowMetrics.deliveryPassAt1).toBe(1)
  expect(greedy.run.targetRecipeKey).not.toBe(baseline.run.targetRecipeKey)
})

it('基准沿用的空间配置只取影响执行的项，不带仓库、成员和 Lead，固定按顺序派，返回副本', () => {
  const space = {
    project: { name: '空间' }, workflows: [], repos: [{ id: 'app', path: 'repos/app', defaultBranch: 'main' }], members: [{ id: 'alice', name: 'Alice', role: 'owner' as const }],
    lead: { maxHops: 3 }, roles: { dev: { harness: 'codex' } }, retry: { transientBackoffMs: [1000] }, contextInline: { maxTokens: 0 },
  }
  const inherited = benchConfig(space)
  expect(inherited).toEqual({ roles: { dev: { harness: 'codex' } }, retry: { transientBackoffMs: [1000] }, contextInline: { maxTokens: 0 }, scheduling: { strategy: 'ordered' } })
  expect(benchConfig({ ...space, scheduling: { harness: { harness: 'codex' }, limits: { space: 2 } } }).scheduling).toEqual({ harness: { harness: 'codex' }, strategy: 'ordered' })
  inherited.retry!.transientBackoffMs!.push(2000)
  expect(space.retry.transientBackoffMs).toEqual([1000])
})
