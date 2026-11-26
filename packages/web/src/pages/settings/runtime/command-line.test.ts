import { describe, expect, it } from 'vitest'
import { commandInput, joinCommand, splitCommand } from './command-line'

describe('Harness argv 无损编辑', () => {
  const cases = [
    ['agent', '--name', 'hello world'],
    ['agent', '--name', "team's room"],
    ['agent', '--flag', ''],
    ['agent', '--json', '{"label":"x"}'],
    ['agent', '--name', "'x'"],
    ['/path with space/agent', 'a"b\'c', '\\path\\file', '$HOME', '{{prompt}}', '; echo x'],
    ['agent', '', '', '\t', '\n', '中文 参数'],
  ]
  it.each(cases.map((argv) => [JSON.stringify(argv), argv] as const))('%s 往返不变', (_, argv) => {
    expect(splitCommand(joinCommand(argv))).toEqual(argv)
  })
  it('相邻引号片段与转义空格合为同一个参数，不展开变量', () => {
    expect(splitCommand('agent pre"a b"post path\\ name $HOME')).toEqual(['agent', 'prea bpost', 'path name', '$HOME'])
  })
  it.each(['agent "oops', "agent 'oops", 'agent \\'])('拒绝不完整命令：%s', (s) => {
    expect(() => splitCommand(s)).toThrow()
    expect(commandInput(s).error).toBeTruthy()
  })
  it('空命令允许预设兜底，但空可执行文件不能保存', () => {
    expect(commandInput('  ').args).toEqual([])
    expect(commandInput('"" arg').error).toBe('可执行文件不能为空')
  })
})
