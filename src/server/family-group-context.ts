import type { ChatMessage } from '@/features/chat/state/types'
import { chatMessageContentForModel } from '@/lib/chat-message-sync'
import { isFamilyGroupSession, type FamilyActor } from '@/lib/family-group'
import { loadSyncManifest, loadSyncSessions, loadSyncSessionTails } from '@/server/chat-sync'

export function linkedFamilyGroups(starSessionId: string) {
  const ids = loadSyncManifest().sessions.map(item => item.id)
  return loadSyncSessions(ids).filter(session => isFamilyGroupSession(session) && session.familyGroup.starSessionId === starSessionId)
}

export function familyGroup(groupId: string) {
  const group = loadSyncSessionTails([groupId], 200)[0]
  return isFamilyGroupSession(group) ? group : null
}

function familyMessage(message: any, actor: FamilyActor) {
  const speaker = message.speaker === 'baby' || message.speaker === 'star'
    ? message.speaker
    : message.role === 'user' ? 'fire' : 'star'
  const label = speaker === 'fire' ? '小火' : speaker === 'baby' ? '宝宝' : '星星'
  const own = speaker === actor
  return {
    id: String(message.id),
    role: own ? 'assistant' : 'user',
    route: message.route === 'claude-code' ? 'claude-code' : 'api',
    content: `[来源：群聊｜说话人：${label}]\n${chatMessageContentForModel(message as ChatMessage)}`,
    ...(own && typeof message.ccAttemptId === 'string' ? { ccAttemptId: message.ccAttemptId } : {}),
    ...(Array.isArray(message.images) ? { images: message.images } : {}),
    timestamp: Number(message.timestamp) || 0,
  }
}

function privateMessage(message: any) {
  return {
    id: String(message.id),
    role: message.role,
    route: message.route === 'claude-code' ? 'claude-code' : 'api',
    content: chatMessageContentForModel(message as ChatMessage),
    ...(typeof message.ccAttemptId === 'string' ? { ccAttemptId: message.ccAttemptId } : {}),
    ...(Array.isArray(message.images) ? { images: message.images } : {}),
    timestamp: Number(message.timestamp) || 0,
  }
}

export function canonicalFamilyMessages(input: {
  conversationId: string
  groupId?: string
  actor?: FamilyActor
  submitted?: any[]
  turnId?: string
}) {
  const direct = loadSyncSessionTails([input.conversationId], 200)[0]
  const groups = input.actor === 'baby'
    ? (input.groupId ? [familyGroup(input.groupId)].filter(Boolean) : [])
    : linkedFamilyGroups(input.conversationId)
  const actor = input.actor || (groups.length ? 'star' : undefined)
  if (!actor) return null

  const byId = new Map<string, any>()
  if (actor === 'star' && direct?.messages) {
    for (const message of direct.messages) byId.set(String(message.id), privateMessage(message))
  }
  for (const group of groups) {
    for (const message of group?.messages || []) byId.set(String(message.id), familyMessage(message, actor))
  }
  for (const message of input.submitted || []) {
    if (!message?.id || byId.has(String(message.id))) continue
    byId.set(String(message.id), actor === 'baby' ? familyMessage(message, actor) : privateMessage(message))
  }
  const current = input.turnId ? byId.get(input.turnId) : undefined
  const messages = Array.from(byId.values())
    .filter(message => message !== current)
    .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
    .slice(current ? -199 : -200)
  if (current) messages.push(current)
  return messages.length ? messages : null
}
