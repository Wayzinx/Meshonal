import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createSimpleTrace, initProject, listDefects, runEvalSuite } from '@meshonal/core'
import { registerEvalCommands, type EvalCli } from './eval.js'
import { registerDefectCommands } from './defect.js'
const roots: string[] = []
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
it('提供可注册的 eval/defect 分发函数并实际落盘缺陷、输出成绩单、支持套件对比与评委校准', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meshonal-eval-cli-')); roots.push(root)
  const stores = await initProject(root)
  await stores.workspaces.createRequirement({ id: 'REQ-001', title: 'CLI' })
  const handlers = new Map<string, (cli: EvalCli) => Promise<number>>()
  const register = (command: string, handler: (cli: EvalCli) => Promise<number>) => { handlers.set(command, handler) }
  registerEvalCommands(register); registerDefectCommands(register)
  expect([...handlers.keys()]).toEqual(['eval', 'defect'])
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const options = { project: root, json: true, help: false, arg: [], autoApprove: false, approve: false, reject: false, noResume: false }
  expect(await handlers.get('defect')!({ positionals: ['report', 'REQ-001'], options: { ...options, title: '缺陷', desc: 'AC-2', severity: 'major' } })).toBe(0)
  expect(await listDefects(stores, 'REQ-001')).toMatchObject([{ id: 'D-1', title: '缺陷' }])
  expect(await handlers.get('eval')!({ positionals: ['scorecards'], options })).toBe(0)
  expect(output).toHaveBeenCalled()

  // 验证 eval compare 与 eval calibrate
  const suite = { id: 'cli-test', title: 'CLI 套件', kind: 'steward' as const, cases: [{ id: 'c1', title: 't1', input: {}, grader: { deterministic: [{ kind: 'includes' as const, value: 'ok' }] } }] }
  const runA = await runEvalSuite(suite, async () => ({ text: 'ok', trace: createSimpleTrace({ source: 'steward', name: 'a' }) }), { outDir: join(root, 'a') })
  const runB = await runEvalSuite(suite, async () => ({ text: 'ok', trace: createSimpleTrace({ source: 'steward', name: 'b' }) }), { outDir: join(root, 'b') })
  expect(await handlers.get('eval')!({ positionals: ['compare', join(root, 'a/runs', `${runA.id}.json`), join(root, 'b/runs', `${runB.id}.json`)], options })).toBe(0)

  const calFile = join(root, 'cal.jsonl')
  const calLines = [
    ...Array.from({ length: 5 }, (_, i) => JSON.stringify({ id: `p${i}`, split: 'holdout', humanOutcome: 'pass', judgeOutcome: 'pass' })),
    ...Array.from({ length: 5 }, (_, i) => JSON.stringify({ id: `f${i}`, split: 'holdout', humanOutcome: 'fail', judgeOutcome: 'fail' })),
  ].join('\n')
  await writeFile(calFile, calLines)
  expect(await handlers.get('eval')!({ positionals: ['calibrate', calFile], options })).toBe(0)

  await expect(handlers.get('eval')!({ positionals: ['bad'], options })).rejects.toThrow('子命令')
})
