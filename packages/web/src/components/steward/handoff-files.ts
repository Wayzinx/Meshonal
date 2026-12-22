export interface HandoffFile { name: string; content: string }
export const MAX_INPUT_BYTES = 256 * 1024
export const fileBytes = (value: string) => new TextEncoder().encode(value).byteLength
export const inputBytes = (files: HandoffFile[]) => files.reduce((sum, file) => sum + fileBytes(file.content), 0)

export function fileProblem(files: HandoffFile[], team: boolean): string | undefined {
  const names = new Set<string>(team ? ['prd.md'] : [])
  for (const f of files) {
    const key = f.name.normalize('NFC').toLowerCase()
    if (!key.trim() || key === '.' || key === '..' || /[\\/\x00-\x1f]/.test(key) || fileBytes(key) > 240) return '请使用有效的文件名，不能包含目录'
    if (team && /[^\w.\-一-龥]/.test(f.name)) return '需求附件名只能用中文、英文、数字、点、下划线和短横线，请改名后再提交'
    if (names.has(key)) return key === 'prd.md' && team ? 'prd.md 用于保存需求正文，请给附件改名' : '文件名重复，请先改名'
    if (f.content.includes('\0')) return '只支持 UTF-8 文本文件'
    names.add(key)
  }
  if (inputBytes(files) > MAX_INPUT_BYTES) return '附件合计超过 256 KiB，请减少附件或删减内容'
}

export async function readInputs(selected: File[], current: HandoffFile[]): Promise<HandoffFile[]> {
  const total = selected.reduce((sum, file) => sum + file.size, inputBytes(current))
  if (total > MAX_INPUT_BYTES) throw new Error('附件合计超过 256 KiB，请减少附件或删减内容')
  return Promise.all(selected.map(readInput))
}

export async function readInput(file: File): Promise<HandoffFile> {
  if (file.size > MAX_INPUT_BYTES) throw new Error('文件超过 256 KiB，请选择更小的文件')
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
    if (content.includes('\0')) throw new Error()
    return { name: file.name, content }
  } catch { throw new Error('无法作为 UTF-8 文本读取，请检查文件格式') }
}
