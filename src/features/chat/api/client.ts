import type { ApiProvider, ChatMessage, ChatSession } from '../state/types'

export class ChatApiError extends Error {
  constructor(message: string, public status?: number) {
    super(message)
    this.name = 'ChatApiError'
  }
}

export type CcStatus = {
  configured: boolean
  available: boolean
  toolsAvailable: boolean
  model: string | null
  version: string | null
  quota: {
    available: boolean
    reason?: string
    source: string
    collectedAt: string | null
    stale?: boolean
    fiveHour?: { usedPercentage: number; resetsAt: string | null; requestCount?: number } | null
    sevenDay?: { usedPercentage: number; resetsAt: string | null; requestCount?: number } | null
  }
  context: {
    available: boolean
    reason?: string
    source: string
    collectedAt: string | null
    usedTokens?: number
    maxTokens?: number | null
    usedPercentage?: number | null
    model?: string | null
    cacheReadTokens?: number
    cacheCreationTokens?: number
  }
}

export type WeChatStatus = {
  connected: boolean
  targetSessionId?: string
  connectedAt?: string
  lastMessageAt?: string
  lastError?: string
  monitor: { running: boolean; pendingCount: number; lastPollAt?: string; lastError?: string }
}

export async function chatApiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (init.signal?.aborted) abort()
  init.signal?.addEventListener('abort', abort, { once: true })
  const timer = timeoutMs > 0 ? setTimeout(abort, timeoutMs) : null
  try {
    return await fetch(input, { ...init, signal: controller.signal, cache: 'no-store' })
  } finally {
    if (timer) clearTimeout(timer)
    init.signal?.removeEventListener('abort', abort)
  }
}

async function chatApiJson<T = any>(input: RequestInfo | URL, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
  const response = await chatApiFetch(input, init, timeoutMs)
  const text = await response.text()
  let data: any = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
  if (!response.ok) throw new ChatApiError(data?.error || data?.message || `请求失败 (${response.status})`, response.status)
  return data as T
}

function jsonInit(method: 'POST' | 'DELETE', body: unknown, signal?: AbortSignal): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }
}

type SessionMeta = Pick<ChatSession, 'title' | 'pinned' | 'createdAt' | 'summaryConfig' | 'familyGroup' | 'windowRole' | 'windowRoleUpdatedAt' | 'generationRoute' | 'generationRouteUpdatedAt' | 'ccModel' | 'ccModelUpdatedAt' | 'conversationMode' | 'conversationModeUpdatedAt' | 'windowConfig' | 'windowConfigUpdatedAt' | 'ccContextState' | 'ccContextStateUpdatedAt'>

export const chatApi = {
  stream: (body: unknown, signal: AbortSignal) =>
    chatApiFetch('/api/chat', jsonInit('POST', body, signal), 0),

  summarize: (body: unknown) =>
    chatApiJson<{ content: string; title?: string }>('/api/chat/summary', jsonInit('POST', body), 0),

  confirmTool: (body: { token: string; approve: boolean; session_id?: string }) =>
    chatApiJson<{ ok: boolean; result?: string }>('/api/tools/confirm', jsonInit('POST', body), 25_000),

  ccStatus: (conversationId?: string) => chatApiJson<CcStatus>(`/api/chat/cc-status${conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : ''}`, {}, 6_000),

  compactCc: (body: { session_id: string; model?: string; mode?: 'chat' | 'work' }) =>
    chatApiJson<{ status: string; checkpoint?: { id: string } | null; before?: CcStatus['context']; after?: CcStatus['context']; error?: string }>('/api/chat/cc-compact', jsonInit('POST', body), 0),

  cancelCcAttempt: (body: { session_id: string; turn_id: string }) =>
    chatApiJson<{ ok: boolean; attempt?: { id: string; status: string } }>('/api/chat/cc-attempt/cancel', jsonInit('POST', body), 8_000),

  familyGroup: {
    start: (body: { session_id: string; turn_id: string; target: 'everyone' | 'star' | 'baby' }) =>
      chatApiJson<{ status: string; order?: string[] }>('/api/chat/family-group', jsonInit('POST', body), 15_000),
    status: (sessionId: string, turnId: string) =>
      chatApiJson<{ status: string; phase?: string; order?: string[]; error?: string }>(`/api/chat/family-group?session_id=${encodeURIComponent(sessionId)}&turn_id=${encodeURIComponent(turnId)}`, {}, 8_000),
  },

  wechat: {
    status: () => chatApiJson<WeChatStatus>('/api/wechat', {}, 8_000),
    startLogin: (targetSessionId: string) =>
      chatApiJson<{ qrcodeId: string; qrcodeUrl: string; targetSessionId: string }>('/api/wechat', jsonInit('POST', { action: 'start_login', targetSessionId }), 25_000),
    pollLogin: (qrcodeId: string, targetSessionId: string, pollBaseUrl?: string, verifyCode?: string) =>
      chatApiJson<{ status: string; message?: string; pollBaseUrl?: string } & Partial<WeChatStatus>>('/api/wechat', jsonInit('POST', { action: 'poll_login', qrcodeId, targetSessionId, pollBaseUrl, verifyCode }), 70_000),
    bindSession: (targetSessionId: string) =>
      chatApiJson<WeChatStatus>('/api/wechat', jsonInit('POST', { action: 'bind_session', targetSessionId }), 10_000),
    disconnect: () => chatApiJson<WeChatStatus>('/api/wechat', jsonInit('POST', { action: 'disconnect' }), 10_000),
  },

  appendMessage: (sessionId: string, message: ChatMessage, sessionMeta: SessionMeta) =>
    chatApiJson('/api/sync', jsonInit('POST', { action: 'append_message', sessionId, message, sessionMeta }), 25_000),

  models: (profileId: string) =>
    chatApiJson<{ models?: any[] }>('/api/models', jsonInit('POST', { profileId }), 25_000),

  modelProfiles: {
    list: () => chatApiJson<{ profiles?: any[] }>('/api/model-profiles'),
    save: (profile: { id: string; provider: ApiProvider; baseUrl: string; apiKey: string }) =>
      chatApiJson('/api/model-profiles', jsonInit('POST', profile), 25_000),
    saveMany: (profiles: Array<{ id: string; provider: ApiProvider; baseUrl: string; apiKey: string }>) =>
      chatApiJson('/api/model-profiles', jsonInit('POST', { profiles }), 25_000),
    remove: (id: string) => chatApiJson('/api/model-profiles', jsonInit('DELETE', { id }), 25_000),
  },
}
