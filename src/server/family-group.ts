import { readChatEventStream } from '@/features/chat/api/event-stream'
import type { ChatMessage, ContentBlock } from '@/features/chat/state/types'
import { isCcModel, normalizeCcEffortForModel } from '@/lib/cc-model'
import { ccSystemPromptForModel } from '@/lib/cc-system-prompt'
import {
  BABY_CC_MODEL, DEFAULT_BABY_SYSTEM_PROMPT, familyReplyId,
  familyOrderFor, familyTurnSuperseded, isFamilyGroupSession, parseFamilyControl,
  type FamilyActor, type FamilyRecipient,
} from '@/lib/family-group'
import { appendSyncSessionMessage, loadSyncManifest, loadSyncSessionTails } from '@/server/chat-sync'

const WAIT_MS = 30_000
const MAX_FOLLOWUPS = 2
const runs = new Map<string, FamilyRunStatus>()
const queues = new Map<string, Promise<void>>()

export interface FamilyRunStatus {
  status: 'queued' | 'running' | 'completed' | 'failed'
  phase: 'queued' | 'base' | 'base_complete' | 'waiting' | 'completed'
  order: FamilyActor[]
  updatedAt: number
  error?: string
}

type ActorResult = { actor: FamilyActor; message?: ChatMessage; wait: boolean; silent: boolean }

function runKey(groupId: string, turnId: string) {
  return `${groupId}:${turnId}`
}

function wait(ms: number) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

function promptFor(session: any, config: any, model: string) {
  const own = session?.windowConfig?.systemPrompt
  const base = own || config?.systemPrompt || ''
  return ccSystemPromptForModel(base, own || config?.ccOpus55SystemPrompt, model)
}

function stripBlocks(blocks: ContentBlock[]) {
  return blocks.flatMap(block => {
    if (block.type !== 'text') return [block]
    const content = String(block.content || '').replace(/<wait_for_other\s*\/>/gi, '').replace(/<silent\s*\/>/gi, '').trim()
    return content ? [{ ...block, content }] : []
  })
}

async function callActor(group: any, actor: FamilyActor, sourceId: string, turnId: string, followup: number): Promise<ActorResult> {
  const star = loadSyncSessionTails([group.familyGroup.starSessionId], 1)[0]
  if (!star) throw new Error('群聊关联的星星私聊已经不存在')
  const config = loadSyncManifest().config || {}
  const actorSession = actor === 'baby' ? group : star
  const conversationId = actor === 'baby' ? group.id : star.id
  const model = actor === 'baby' ? BABY_CC_MODEL : isCcModel(star.ccModel) ? star.ccModel : undefined
  if (!model) throw new Error('星星的 CC 模型无效')
  const system = actor === 'baby'
    ? (group.windowConfig?.systemPrompt || DEFAULT_BABY_SYSTEM_PROMPT)
    : promptFor(star, config, model)
  const protocol = `[家庭群聊]\n本轮回复会发送到群聊“${group.title || '我们的家'}”，小火、星星和宝宝都能看到。只回应最新一条来自其他成员的消息。\n如果说完后想等另一位 AI 接话，在末尾附上 <wait_for_other/>。如果这是一次挂机续话、你读完后觉得没有必要再说，必须只输出 [SILENT]；不要为了证明在线而硬接话。`
  const requestId = followup > 0 ? `family:${turnId}:${actor}:followup:${followup}` : `family:${turnId}:${actor}`
  let response: Response
  for (;;) {
    response = await fetch(`http://localhost:${process.env.PORT || 3000}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-lumbre-internal': process.env.LUMBRE_INTERNAL_SECRET || process.env.LUMBRE_AUTH_SECRET || process.env.LUMBRE_ACCESS_PASSWORD || '',
      },
      body: JSON.stringify({
        generation_route: 'claude-code', cc_model: model,
        cc_effort: normalizeCcEffortForModel(model, actorSession.windowConfig?.ccEffort || config.ccEffort),
        turn_id: requestId,
        messages: [{ id: sourceId, role: 'user', route: 'claude-code', content: '家庭群聊有一条新消息。' }],
        system, stream: true, session_id: conversationId,
        family_group_id: group.id, family_actor: actor,
        tools_enabled: true, max_tool_calls: actor === 'baby' ? 1 : undefined,
        client_volatile_context: protocol,
      }),
    })
    if (response.status !== 409) break
    const body = await response.text()
    if (!body.includes('conversation_busy')) throw new Error(`群聊排队失败 (${response.status})`)
    await wait(750)
  }
  if (!response.ok) throw new Error(`群聊里的${actor === 'baby' ? '宝宝' : '星星'}暂时没有接通 (${response.status})`)

  let text = ''
  let thinking = ''
  let toolCalls: any[] = []
  let blocks: ContentBlock[] = []
  let done: any = {}
  for await (const event of readChatEventStream(response)) {
    if (event.type === 'text') {
      const content = String(event.content || '')
      text += content
      const last = blocks.at(-1)
      if (last?.type === 'text') last.content = String(last.content || '') + content
      else blocks.push({ type: 'text', content })
    } else if (event.type === 'thinking') {
      const content = String(event.content || '')
      thinking += content
      const last = blocks.at(-1)
      if (last?.type === 'thinking') last.content = String(last.content || '') + content
      else blocks.push({ type: 'thinking', content })
    } else if (event.type === 'tool_call') {
      const call = { name: String(event.name || ''), input: event.input || {}, result: String(event.result || '') }
      toolCalls.push(call)
      blocks.push({ type: 'tool_call', ...call })
    } else if (event.type === 'error') throw new Error(String(event.content || '群聊生成失败'))
    else if (event.type === 'done') done = event
  }
  const control = parseFamilyControl(text)
  if (control.silent) return { actor, wait: false, silent: true }
  const message: ChatMessage = {
    id: familyReplyId(turnId, actor, followup),
    role: 'assistant', speaker: actor, familyTurnId: turnId, familyFollowup: followup || undefined,
    route: 'claude-code', content: control.text || '…', timestamp: Date.now(),
    thinking: thinking || undefined, tool_calls: toolCalls.length ? toolCalls : undefined,
    content_blocks: blocks.length ? stripBlocks(blocks) : undefined,
    input_tokens: Number(done.input_tokens) || undefined,
    output_tokens: Number(done.output_tokens) || undefined,
    cache_read_tokens: Number(done.cache_read_tokens) || undefined,
    cache_creation_tokens: Number(done.cache_creation_tokens) || undefined,
    ccAttemptId: typeof done.attempt_id === 'string' ? done.attempt_id : undefined,
    ccSessionFingerprint: typeof done.session_fingerprint === 'string' ? done.session_fingerprint : undefined,
    ccSessionMode: ['bootstrap', 'resume', 'rebase'].includes(String(done.session_mode)) ? done.session_mode : undefined,
    ccSessionReason: typeof done.session_reason === 'string' ? done.session_reason : undefined,
    modelId: model, providerId: 'claude-code',
  }
  appendSyncSessionMessage(group.id, message)
  return { actor, message, wait: control.wait, silent: false }
}

function latestOther(messages: ChatMessage[], actor: FamilyActor, after: number) {
  return [...messages].reverse().find(message => message.timestamp > after && message.speaker && message.speaker !== actor)
}

async function executeTurn(groupId: string, turnId: string, target: FamilyRecipient, seed?: ActorResult) {
  const key = runKey(groupId, turnId)
  const order = familyOrderFor(turnId, target)
  runs.set(key, { status: 'running', phase: 'base', order, updatedAt: Date.now() })
  const waiters = new Map<FamilyActor, ActorResult>()
  if (seed?.wait) waiters.set(seed.actor, seed)
  try {
    for (const actor of order) {
      const group = loadSyncSessionTails([groupId], 240)[0]
      if (!isFamilyGroupSession(group)) throw new Error('群聊不存在')
      const existing = group.messages?.find((message: any) => message.id === familyReplyId(turnId, actor))
      const result = existing
        ? { actor, message: existing, wait: false, silent: false } as ActorResult
        : await callActor(group, actor, turnId, turnId, 0)
      if (result.wait) waiters.set(actor, result)
    }
    runs.set(key, { status: 'running', phase: 'base_complete', order, updatedAt: Date.now() })

    for (let followup = 1; followup <= MAX_FOLLOWUPS; followup++) {
      const group = loadSyncSessionTails([groupId], 260)[0]
      if (!isFamilyGroupSession(group)) break
      if (familyTurnSuperseded(group.messages || [], turnId)) break
      const candidate = Array.from(waiters.values()).find(item => item.message && latestOther(group.messages || [], item.actor, item.message.timestamp))
      if (!candidate?.message) break
      runs.set(key, { status: 'running', phase: 'waiting', order, updatedAt: Date.now() })
      const dueAt = candidate.message.timestamp + WAIT_MS
      const turnStartedAt = Number(group.messages?.find((message: any) => message.id === turnId)?.timestamp) || 0
      let superseded = false
      while (Date.now() < dueAt) {
        await wait(Math.min(500, dueAt - Date.now()))
        const latest = loadSyncSessionTails([groupId], 20)[0]
        if (!isFamilyGroupSession(latest) || familyTurnSuperseded(latest.messages || [], turnId, turnStartedAt)) {
          superseded = true
          break
        }
      }
      if (superseded) break
      waiters.delete(candidate.actor)
      const fresh = loadSyncSessionTails([groupId], 260)[0]
      if (!isFamilyGroupSession(fresh)) break
      const other = latestOther(fresh.messages || [], candidate.actor, candidate.message.timestamp)
      if (!other) break
      const result = await callActor(fresh, candidate.actor, other.id, turnId, followup)
      if (result.wait) waiters.set(candidate.actor, result)
    }
    runs.set(key, { status: 'completed', phase: 'completed', order, updatedAt: Date.now() })
  } catch (error: any) {
    runs.set(key, { status: 'failed', phase: 'completed', order, updatedAt: Date.now(), error: error?.message || '群聊生成失败' })
  } finally {
    const timer = setTimeout(() => runs.delete(key), 10 * 60_000)
    timer.unref?.()
  }
}

function enqueue(groupId: string, task: () => Promise<void>) {
  const previous = queues.get(groupId) || Promise.resolve()
  const current = previous.catch(() => {}).then(task)
  queues.set(groupId, current)
  void current.finally(() => { if (queues.get(groupId) === current) queues.delete(groupId) })
}

export function startFamilyGroupTurn(groupId: string, turnId: string, target: FamilyRecipient = 'everyone') {
  const key = runKey(groupId, turnId)
  const current = runs.get(key)
  if (current && current.status !== 'failed') return current
  const order = familyOrderFor(turnId, target)
  const status: FamilyRunStatus = { status: 'queued', phase: 'queued', order, updatedAt: Date.now() }
  runs.set(key, status)
  enqueue(groupId, () => executeTurn(groupId, turnId, target))
  return status
}

export function startFamilyGroupFromStarWake(groupId: string, starMessage: ChatMessage, waitForBaby = false) {
  const key = runKey(groupId, starMessage.id)
  const status: FamilyRunStatus = { status: 'queued', phase: 'queued', order: ['baby'], updatedAt: Date.now() }
  runs.set(key, status)
  enqueue(groupId, () => executeTurn(groupId, starMessage.id, 'baby', { actor: 'star', message: starMessage, wait: waitForBaby, silent: false }))
  return status
}

export function familyGroupRunStatus(groupId: string, turnId: string) {
  return runs.get(runKey(groupId, turnId)) || null
}
