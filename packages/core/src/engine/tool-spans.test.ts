import { expect, it } from 'vitest'
import { ToolSpans } from './tool-spans.js'

const start = (callId: string, input = '{}') => ({ type: 'tool_call' as const, tool: 'Bash', input, callId, phase: 'start' as const })
const end = (callId: string, output = '') => ({ type: 'tool_call' as const, tool: 'Bash', input: '{}', output, callId, phase: 'end' as const })

it('调用之间和调用之外算空闲，两头各放宽一点；还没结束的调用一直算在跑', () => {
  const spans = new ToolSpans()
  expect(spans.idleAt([0])).toBe(true)
  spans.add(start('a'), 10_000); spans.add(end('a'), 20_000)
  expect([5_000, 9_000, 15_000, 21_000, 25_000].map((at) => spans.idleAt([at]))).toEqual([true, false, false, false, true])
  expect(spans.idleAt([5_000, 15_000])).toBe(false)
  spans.add(start('b'), 60_000)
  expect(spans.idleAt([40_000])).toBe(true)
  expect(spans.idleAt([600_000])).toBe(false)
})

it.each([
  ['Claude 的后台参数', '{"command":"npm run dev","run_in_background":true}'],
  ['nohup', 'nohup node server.js > out.log'],
  ['命令末尾的 &', '/bin/zsh -lc "npm run dev > out.log 2>&1 &"'],
  ['换行前的 &', '{"command":"npm run dev &\\nsleep 3"}'],
])('转到后台的命令结束后还会写文件，之后都不算空闲：%s', (_name, input) => {
  const spans = new ToolSpans()
  spans.add(start('a', input), 10_000); spans.add(end('a'), 11_000)
  expect(spans.idleAt([5_000])).toBe(true)
  expect(spans.idleAt([90_000])).toBe(false)
})

it('&&、重定向和网址里的 & 不是后台命令；执行器自己把超时命令转后台时看输出', () => {
  const plain = new ToolSpans()
  plain.add(start('a', 'npm test && curl "https://x.test/?a=1&b=2" >out 2>&1; tail &>log -1 f'), 10_000); plain.add(end('a'), 11_000)
  expect(plain.idleAt([90_000])).toBe(true)
  const moved = new ToolSpans()
  moved.add(start('a', 'npm test'), 10_000); moved.add(end('a', 'Command running in background with ID: bash_1'), 11_000)
  expect(moved.idleAt([90_000])).toBe(false)
})

it('不分两拍的调用说明时间段不全，一律不排除', () => {
  const spans = new ToolSpans()
  spans.add({ type: 'tool_call', tool: 'spawn_agent', input: 'sub', ok: true }, 10_000)
  expect(spans.idleAt([90_000])).toBe(false)
})
