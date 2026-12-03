import type { DeliveryReceipt } from '../types.js'
import { scanSecretLeaks } from '../util/secret-leak.js'

export const PR_RECEIPT_MARKER = '<!-- meshonal:pr-receipt -->'
const RECEIPT_BLOCK_RE = /<details>\s*<summary>Meshonal delivery receipt \([a-f0-9]{7,40}\)<\/summary>[\s\S]*?```json\s*([\s\S]*?)\s*```[\s\S]*?<\/details>\s*\n*[^\n]*<!-- meshonal:pr-receipt -->/m

const PUBLIC_LEAK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'macOS 本地用户路径', pattern: /\/Users\/[A-Za-z0-9._-]+\// },
  { label: 'Linux 本地用户路径', pattern: /\/home\/[A-Za-z0-9._-]+\// },
  { label: 'Windows 本地用户路径', pattern: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/ },
  { label: '个人邮箱', pattern: /\b[A-Za-z0-9._%+-]+@(?!example\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
]

/** 公开防泄密扫描：写入 PR 前同时检查高危密钥、本机绝对路径与个人邮箱。 */
export function scanPublicReceiptLeaks(text: string): string[] {
  const leaks = scanSecretLeaks(text).map((f) => f.label)
  for (const { label, pattern } of PUBLIC_LEAK_PATTERNS) {
    if (pattern.test(text)) leaks.push(label)
  }
  return [...new Set(leaks)]
}

export function buildDeliveryReceipt(input: {
  head: string
  tree?: string
  patchId?: string
  requirementId: string
  runId: string
  checks: DeliveryReceipt['checks']
}): DeliveryReceipt {
  if (!/^[a-f0-9]{7,40}$/i.test(input.head)) throw new Error(`无效的 commit SHA：${input.head}`)
  return {
    schema: 'meshonal.delivery-receipt.v1',
    head: input.head.toLowerCase(),
    ...(input.tree ? { tree: input.tree } : {}),
    ...(input.patchId ? { patchId: input.patchId } : {}),
    requirementId: input.requirementId,
    runId: input.runId,
    generatedAt: new Date().toISOString(),
    checks: input.checks,
  }
}

export function renderReceiptFooterLine(receipt: DeliveryReceipt, publicUrl?: string): string {
  const shortSha = receipt.head.slice(0, 7)
  const parts: string[] = []
  if (receipt.checks.acTotal > 0) parts.push(`AC ${receipt.checks.acVerified}/${receipt.checks.acTotal}`)
  if (receipt.checks.reviewPasses > 0) parts.push('cross-reviewed')
  if (receipt.checks.crossModelVerified) parts.push('2nd-model verified')
  if (receipt.checks.testsPassed > 0) parts.push(`${receipt.checks.testsPassed} tests green`)
  const brand = publicUrl ? `[Meshonal](${publicUrl})` : 'Meshonal'
  return `Verified by ${brand} (\`${shortSha}\`: ${parts.join(', ') || 'checked'}) ${PR_RECEIPT_MARKER}`
}

/** 渲染可嵌入 PR Body 的折叠 JSON 回执 + 单行摘要页脚；命中公开防泄密规则时直接拒绝。 */
export function renderPrReceiptMarkdown(receipt: DeliveryReceipt, publicUrl?: string): string {
  if (receipt.voided) throw new Error('已作废的交付回执不能生成公开页脚')
  const shortSha = receipt.head.slice(0, 7)
  const jsonText = JSON.stringify(receipt, null, 2)
  const footer = renderReceiptFooterLine(receipt, publicUrl)
  const block = [
    `<details>`,
    `<summary>Meshonal delivery receipt (${shortSha})</summary>`,
    '',
    '```json',
    jsonText,
    '```',
    '</details>',
    '',
    footer,
  ].join('\n')

  const leaks = scanPublicReceiptLeaks(block)
  if (leaks.length) {
    throw new Error(`PR 交付回执命中公开防泄密规则，已拒绝写入：${leaks.join('、')}`)
  }
  return block
}

export function stripPrReceipt(prBody: string): string {
  return prBody.replace(RECEIPT_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

export function upsertPrReceipt(prBody: string, receipt: DeliveryReceipt, publicUrl?: string): string {
  const clean = stripPrReceipt(prBody)
  const block = renderPrReceiptMarkdown(receipt, publicUrl)
  return clean ? `${clean}\n\n${block}` : block
}

/**
 * 校验 PR Body 中的交付回执是否与实时 head SHA 严格绑定且未被篡改/泄密（docs/design/39 §3.2）。
 */
export function verifyPrReceiptBody(prBody: string, liveHeadSha: string): { ok: boolean; receipt?: DeliveryReceipt; reasons: string[] } {
  const reasons: string[] = []
  const match = RECEIPT_BLOCK_RE.exec(prBody)
  if (!match) return { ok: false, reasons: ['PR 正文未包含有效的 Meshonal delivery receipt 回执块'] }

  let receipt: DeliveryReceipt
  try {
    receipt = JSON.parse(match[1]!) as DeliveryReceipt
  } catch {
    return { ok: false, reasons: ['回执 JSON 解析失败'] }
  }

  if (receipt.schema !== 'meshonal.delivery-receipt.v1') reasons.push(`未知回执 schema：${String(receipt.schema)}`)
  if (receipt.voided) reasons.push(`回执已作废：${receipt.voided.reason}`)
  const live = liveHeadSha.toLowerCase()
  if (!live.startsWith(receipt.head) && !receipt.head.startsWith(live)) {
    reasons.push(`提交 SHA 不匹配：回执绑定 ${receipt.head.slice(0, 7)}，当前 PR HEAD 为 ${live.slice(0, 7)}`)
  }
  const expectedFooter = renderReceiptFooterLine(receipt)
  const shortSha = receipt.head.slice(0, 7)
  if (!match[0].includes(`\`${shortSha}\``)) reasons.push('页脚短 SHA 与 JSON head 不一致')
  if (receipt.checks.testsPassed > 0 && !match[0].includes(`${receipt.checks.testsPassed} tests green`) && expectedFooter.includes('tests green')) {
    reasons.push('页脚测试通过声明与 JSON 记录不一致')
  }
  const leaks = scanPublicReceiptLeaks(match[0])
  if (leaks.length) reasons.push(`回执触发公开防泄密规则：${leaks.join('、')}`)

  return { ok: reasons.length === 0, receipt, reasons }
}

/**
 * 后续新提交推进 PR 时的自动续绑或撤除逻辑：
 * - 产品代码 patchId 未变：续绑新 SHA（若 tree 变化则自动清零 testsPassed 撤下 tests green）；
 * - 产品代码已变或被作废：自动彻底移除旧回执块，绝不留虚假通过声明。
 */
export function carryOrVoidPrReceipt(
  prBody: string,
  next: { newHead: string; newTree?: string; newPatchId?: string; voidReason?: string; publicUrl?: string },
): { body: string; action: 'carried' | 'voided' | 'none' } {
  const match = RECEIPT_BLOCK_RE.exec(prBody)
  if (!match) return { body: prBody, action: 'none' }
  if (next.voidReason) return { body: stripPrReceipt(prBody), action: 'voided' }

  let existing: DeliveryReceipt
  try {
    existing = JSON.parse(match[1]!) as DeliveryReceipt
  } catch {
    return { body: stripPrReceipt(prBody), action: 'voided' }
  }

  if (!existing.patchId || !next.newPatchId || existing.patchId !== next.newPatchId) {
    return { body: stripPrReceipt(prBody), action: 'voided' }
  }

  const treeChanged = Boolean(existing.tree && next.newTree && existing.tree !== next.newTree)
  const carried: DeliveryReceipt = {
    ...existing,
    head: next.newHead.toLowerCase(),
    ...(next.newTree ? { tree: next.newTree } : {}),
    checks: {
      ...existing.checks,
      ...(treeChanged ? { testsPassed: 0 } : {}),
    },
  }
  return { body: upsertPrReceipt(prBody, carried, next.publicUrl), action: 'carried' }
}
