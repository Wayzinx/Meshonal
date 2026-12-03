import { randomUUID } from 'node:crypto'
import type { AnnotationBatchSubmitRequest, AnnotationBatchSubmitResponse } from '../api.js'
import type { ProjectStores } from '../interfaces.js'
import type { Actor, ArtifactComment } from '../types.js'
import { formatAnnotationFeedback, verifyArtifactAnchor } from './anchor.js'

export interface AnnotationDispatchCallbacks {
  answerHuman?: (requestId: string, feedback: string, actor: Actor) => Promise<void>
  notifyLead?: (requirementId: string, feedback: string, actor: Actor, batchId: string) => Promise<void>
}

/**
 * 批量提交人工行内批注（docs/design/37 §3.2/3.3）：
 * 1. 机械核验每条批注锚点并写入需求 comments.jsonl（共用 batchId）；
 * 2. 拼装结构化反馈 Prompt；
 * 3. 按 target 路由至审批驳回、需求群 Lead 或仅留痕。
 */
export async function submitAnnotationBatch(
  stores: ProjectStores,
  input: AnnotationBatchSubmitRequest,
  actor: Actor,
  callbacks: AnnotationDispatchCallbacks = {},
): Promise<AnnotationBatchSubmitResponse> {
  if (!input.items.length) throw new Error('批注批次不能为空')
  const batchId = `ann_${randomUUID().slice(0, 12)}`
  const contentCache = new Map<string, string>()
  const created: ArtifactComment[] = []

  for (const item of input.items) {
    let anchorStatus = undefined
    if (item.anchor?.scope === 'artifact') {
      const key = `${item.path}@${item.version}`
      let text = contentCache.get(key)
      if (text === undefined) {
        const buf = await stores.workspaces.readArtifact({ workspace: input.requirementId, path: item.path, version: item.version })
        text = buf ? buf.toString('utf8') : ''
        contentCache.set(key, text)
      }
      anchorStatus = verifyArtifactAnchor(item.anchor, text).status
    }
    const saved = await stores.workspaces.addComment(input.requirementId, {
      path: item.path,
      version: item.version,
      author: actor,
      body: item.body,
      kind: item.kind ?? 'comment',
      ...(item.anchor ? { anchor: item.anchor } : {}),
      ...(item.replacement !== undefined ? { replacement: item.replacement } : {}),
      ...(item.severity ? { severity: item.severity } : {}),
      batchId,
      ...(anchorStatus ? { anchorStatus } : {}),
    })
    created.push(saved)
  }

  const feedbackPrompt = formatAnnotationFeedback(created, input.summary)
  const target = input.target ?? { kind: 'record' as const }
  let dispatchedTo: AnnotationBatchSubmitResponse['dispatchedTo'] = target.kind

  if (target.kind === 'human' && target.requestId && callbacks.answerHuman) {
    await callbacks.answerHuman(target.requestId, feedbackPrompt, actor)
  } else if (target.kind === 'lead') {
    if (callbacks.notifyLead) {
      await callbacks.notifyLead(input.requirementId, feedbackPrompt, actor, batchId)
    } else {
      dispatchedTo = 'record'
      await stores.chat.ensureRoom(input.requirementId)
      await stores.chat.post(input.requirementId, {
        author: actor,
        kind: 'text',
        text: `[行内评审批注 ${batchId}]\n${feedbackPrompt}`,
      })
    }
  } else if (target.kind === 'review' && target.runId) {
    await stores.events.append(target.runId, {
      type: 'annotation.submitted',
      actor,
      ...(target.nodeId ? { nodeId: target.nodeId } : {}),
      data: { batchId, targetKind: 'review', count: created.length, targetId: target.nodeId },
    })
  } else {
    dispatchedTo = 'record'
  }

  if (target.runId && target.kind !== 'review') {
    await stores.events.append(target.runId, {
      type: 'annotation.submitted',
      actor,
      ...(target.nodeId ? { nodeId: target.nodeId } : {}),
      data: { batchId, targetKind: dispatchedTo, count: created.length, targetId: target.requestId ?? target.nodeId },
    })
  }

  return { batchId, comments: created, dispatchedTo, feedbackPrompt }
}
