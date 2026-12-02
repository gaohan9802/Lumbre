import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'

const root = mkdtempSync(path.join(tmpdir(), 'lumbre-family-context-'))
process.env.DATA_DIR = root

let sync: typeof import('../../src/server/chat-sync')
let context: typeof import('../../src/server/family-group-context')

before(async () => {
  sync = await import('../../src/server/chat-sync')
  context = await import('../../src/server/family-group-context')
  sync.mergeSyncDelta({ sessions: [
    {
      id: 'star-private', title: '星星', windowRole: 'chat', generationRoute: 'claude-code',
      createdAt: 1, updatedAt: 20, pinned: false,
      messages: [
        { id: 'private-fire', role: 'user', content: '私聊里的话', timestamp: 10 },
        { id: 'private-star', role: 'assistant', content: '私聊回复', timestamp: 20, ccAttemptId: 'attempt-private' },
      ],
    },
    {
      id: 'family-home', title: '我们的家', windowRole: 'chat', generationRoute: 'claude-code',
      familyGroup: { starSessionId: 'star-private', babyName: '宝宝', updatedAt: 1 },
      createdAt: 1, updatedAt: 50, pinned: false,
      messages: [
        { id: 'group-fire', role: 'user', speaker: 'fire', content: '大家早上好', timestamp: 30 },
        { id: 'group-baby', role: 'assistant', speaker: 'baby', content: '早上好呀', timestamp: 40, ccAttemptId: 'attempt-baby' },
        { id: 'group-star', role: 'assistant', speaker: 'star', content: '都醒啦', timestamp: 50, ccAttemptId: 'attempt-star' },
      ],
    },
  ], tombstones: {} })
})

after(() => rmSync(root, { recursive: true, force: true }))

test('Star keeps one canonical history across private and family chat', () => {
  const messages = context.canonicalFamilyMessages({ conversationId: 'star-private' })!
  assert.deepEqual(messages.map(message => message.id), ['private-fire', 'private-star', 'group-fire', 'group-baby', 'group-star'])
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user', 'user', 'assistant'])
  assert.match(messages[3].content, /说话人：宝宝/)
  assert.equal(messages[4].ccAttemptId, 'attempt-star')
})

test('Baby receives only the group and keeps its own assistant anchors', () => {
  const messages = context.canonicalFamilyMessages({
    conversationId: 'family-home', groupId: 'family-home', actor: 'baby',
  })!
  assert.deepEqual(messages.map(message => message.id), ['group-fire', 'group-baby', 'group-star'])
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user'])
  assert.equal(messages[1].ccAttemptId, 'attempt-baby')
  assert.equal(messages.some(message => message.id === 'private-fire'), false)
})

test('Current Star turn stays last when an unattended wake has no timestamp', () => {
  const messages = context.canonicalFamilyMessages({
    conversationId: 'star-private',
    submitted: [{ id: 'wake-turn', role: 'user', content: '醒来看一眼' }],
    turnId: 'wake-turn',
  })!
  assert.equal(messages.at(-1)?.id, 'wake-turn')
  assert.equal(messages.at(-1)?.role, 'user')
})
