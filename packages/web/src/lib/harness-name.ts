const HARNESS_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  trae: 'Trae',
  gemini: 'Gemini',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  qwen: 'Qwen',
  kimi: 'Kimi',
  pi: 'Pi',
  dsh: 'DSH',
  native: '内置模型',
  mock: '演示 Agent',
}

/** 归一化 harness 标识（claude-acp -> claude-code，codex-acp -> codex），便于取名和取图标。 */
export function normalizeHarnessKey(raw?: string): string | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'claude' || lower === 'claude-acp' || lower.startsWith('claude-code')) return 'claude-code'
  if (lower === 'codex-acp' || lower.startsWith('codex')) return 'codex'
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity'
  if (lower === 'gemini-acp' || lower.startsWith('gemini')) return 'gemini'
  return lower
}

export function harnessDisplayName(raw?: string): string {
  const key = normalizeHarnessKey(raw)
  if (!key) return 'Agent'
  return HARNESS_NAMES[key] ?? raw!
}
