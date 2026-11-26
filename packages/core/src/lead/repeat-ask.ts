import type { AttentionItem } from '../interfaces.js'

/**
 * Lead 重复提问的拦截。
 *
 * 为什么放在平台而不是只写进 Lead 的提示词：真实需求里 Lead 把同一个"请补材料"的问题换着说法问了三遍，
 * 人每次都答"按推荐来"，每一遍都要等人几个小时才发现没有推进。提示词里的纪律约束不住这种循环，
 * 平台必须在动作执行前拒掉，并把"已经答过、答的是什么"喂回给 Lead，让它按答复继续干。
 */

/** 去掉空白与标点后按字符二元组切分：中文没有词边界，二元组对换说法、调语序的重复问题足够稳。 */
function bigrams(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const grams = new Set<string>()
  for (let index = 0; index < normalized.length - 1; index++) grams.add(normalized.slice(index, index + 2))
  if (!grams.size && normalized) grams.add(normalized)
  return grams
}

/** 两段提问的相似度（0..1，Jaccard）。 */
export function askSimilarity(a: string, b: string): number {
  const left = bigrams(a)
  const right = bigrams(b)
  if (!left.size || !right.size) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared++
  return shared / (left.size + right.size - shared)
}

/**
 * 阈值按真实数据定：出事需求里互为重复的提问两两相似度 0.65 / 0.68，不相关的提问都低于 0.25。
 * 取 0.5 留出两边的余量——宁可漏拦一次，也不能把正当的新问题拦掉。
 */
export const REPEAT_ASK_THRESHOLD = 0.5

/**
 * 在同一需求里 Lead 发过的提问中找出与这次重复的那一条（最相似的一条）。
 *
 * 只看 answer / choice：审批（approve）被打回后改完再提一次是正常流程，不算重复提问。
 */
export function findRepeatedAsk(ask: string, earlier: AttentionItem[], threshold = REPEAT_ASK_THRESHOLD): AttentionItem | undefined {
  let best: { item: AttentionItem; score: number } | undefined
  for (const item of earlier) {
    if (item.nodeId !== 'lead' || item.form === 'approve') continue
    const score = askSimilarity(ask, item.ask)
    if (score >= threshold && (!best || score > best.score)) best = { item, score }
  }
  return best?.item
}

/** 拒绝理由直接回给 Lead：必须说清"答过什么"和"接下来该怎么办"，否则它只会再换个说法问。 */
export function repeatedAskMessage(item: AttentionItem): string {
  if (!item.answeredAt) return `同一个问题已有待办在等回答（${item.requestId}），不要重复发起；等待期间先推进不依赖这个答复的工作`
  const answer = (item.answer ?? item.decision ?? '').trim()
  return `这个问题已经问过并得到答复（${item.requestId}：「${answer || '无附言'}」）。不要重复提问：按答复执行；`
    + '答复里没有你要的材料，说明对方给不出，把缺口记为风险或阻塞项后继续推进其余工作'
}
