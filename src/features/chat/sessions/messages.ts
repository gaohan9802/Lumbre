import type { ChatMessage, MessageVersion } from '@/features/chat/state/types'

export function sessionTitleFromMessage(text: string) {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, 24) : '新的对话'
}

export function assistantReplyId(turnId: string) {
  return `reply:${turnId}`
}

export function snapshotOfMessage(message: ChatMessage): MessageVersion {
  return {
    route: message.route,
    ccAttemptId: message.ccAttemptId,
    ccSessionFingerprint: message.ccSessionFingerprint,
    ccSessionMode: message.ccSessionMode,
    ccSessionReason: message.ccSessionReason,
    ccCompacted: message.ccCompacted,
    ccGenerationState: message.ccGenerationState,
    content: message.content,
    content_blocks: message.content_blocks,
    bubbleLayout: message.bubbleLayout,
    replyMode: message.replyMode,
    thinking: message.thinking,
    timestamp: message.timestamp,
    input_tokens: message.input_tokens,
    output_tokens: message.output_tokens,
    cache_read_tokens: message.cache_read_tokens,
    cache_creation_tokens: message.cache_creation_tokens,
    request_audit: message.request_audit,
    tool_calls: message.tool_calls,
    providerId: message.providerId,
    modelId: message.modelId,
    sharedCard: message.sharedCard,
  }
}
