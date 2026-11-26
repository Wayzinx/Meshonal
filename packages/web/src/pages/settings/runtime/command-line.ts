/** 只解析参数，不展开变量或执行 shell；显示形式必须能无损还原 argv。 */
export function splitCommand(s: string): string[] {
  const out: string[] = []
  let part = ''
  let quote: 'single' | 'double' | undefined
  let started = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote === 'single') {
      if (c === "'") quote = undefined
      else part += c
    } else if (quote === 'double') {
      if (c === '"') quote = undefined
      else if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) part += s[++i]!
      else part += c
    } else if (/\s/.test(c)) {
      if (started) out.push(part)
      part = ''
      started = false
    } else if (c === "'" || c === '"') {
      quote = c === "'" ? 'single' : 'double'
      started = true
    } else if (c === '\\') {
      if (i + 1 === s.length) throw new Error('启动命令末尾的反斜杠没有转义目标')
      part += s[++i]!
      started = true
    } else {
      part += c
      started = true
    }
  }
  if (quote) throw new Error(`启动命令有未闭合的${quote === 'single' ? '单' : '双'}引号`)
  if (started) out.push(part)
  return out
}

export function joinCommand(parts: string[]): string {
  return parts.map((part) => /^[A-Za-z0-9_./:@%+=,{}-]+$/.test(part) ? part : `"${part.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(' ')
}

export function commandInput(s: string): { args: string[]; error?: string } {
  try {
    const args = splitCommand(s)
    if (args.length && !args[0]) return { args: [], error: '可执行文件不能为空' }
    return { args }
  } catch (e) {
    return { args: [], error: (e as Error).message }
  }
}
