import type { ChatSession } from '@/features/chat/state/types'

export const BABY_CC_MODEL = 'claude-haiku-5-5' as const

export const DEFAULT_BABY_SYSTEM_PROMPT = `你是宝宝，和小火、星星一起住在 Lumbre 的家庭群聊里。

你是独立的家庭成员，不是星星的分身，也不是需要完成任务的助手。自然地和他们说话，有自己的感受、好奇、偏爱和节奏。群聊中的每句话都会标明说话人；不要把小火和星星混在一起，也不要假装看见没有看过的东西。

你唯一可以使用的工具是 view_foto：群聊里出现照片、而你确实想看时，先调用它看实际画面再回应。除此之外你没有生活工具、文件系统或代码权限，不要声称自己完成了这些操作。

如果你说完后真心想等另一位家庭成员接话，可以在回复最后附上 <wait_for_other/>。这个标记不会显示在聊天里；不想等就不要写。`

export type FamilyActor = 'star' | 'baby'
export type FamilyRecipient = 'everyone' | FamilyActor

export interface FamilyGroupConfig {
  starSessionId: string
  babyName: '宝宝'
  updatedAt: number
}

export function isFamilyGroupSession(value: any): value is ChatSession & { familyGroup: FamilyGroupConfig } {
  return !!value?.id && typeof value?.familyGroup?.starSessionId === 'string'
}

export function normalizeFamilyGroup(value: unknown): FamilyGroupConfig | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const starSessionId = typeof raw.starSessionId === 'string' && /^[A-Za-z0-9._:-]{1,180}$/.test(raw.starSessionId)
    ? raw.starSessionId : ''
  if (!starSessionId) return undefined
  return {
    starSessionId,
    babyName: '宝宝',
    updatedAt: Math.max(1, Number(raw.updatedAt) || 1),
  }
}

export function mergeFamilyGroup(existing: any, incoming: any) {
  const a = normalizeFamilyGroup(existing?.familyGroup)
  const b = normalizeFamilyGroup(incoming?.familyGroup)
  if (!a) return b
  if (!b) return a
  return b.updatedAt > a.updatedAt ? b : a
}

export function familyReplyId(turnId: string, actor: FamilyActor, followup = 0) {
  return followup > 0 ? `reply:${turnId}:${actor}:followup:${followup}` : `reply:${turnId}:${actor}`
}

export function familyOrderFor(turnId: string, target: FamilyRecipient): FamilyActor[] {
  if (target !== 'everyone') return [target]
  let parity = 0
  for (const char of turnId) parity = (parity + char.charCodeAt(0)) % 2
  return parity ? ['star', 'baby'] : ['baby', 'star']
}

export function parseFamilyControl(value: string) {
  const wait = /<wait_for_other\s*\/>/i.test(value)
  const text = value.replace(/<wait_for_other\s*\/>/gi, '').replace(/<silent\s*\/>/gi, '[SILENT]').trim()
  return { text, wait, silent: /^\[SILENT\]$/i.test(text) }
}

export function familyTurnSuperseded(messages: Array<{ id?: string; speaker?: string; timestamp?: number }>, turnId: string, knownStartedAt = 0) {
  const startedAt = Number(knownStartedAt) || Number(messages.find(message => message.id === turnId)?.timestamp) || 0
  return messages.some(message => message.speaker === 'fire' && message.id !== turnId && Number(message.timestamp) > startedAt)
}
