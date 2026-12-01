import assert from 'node:assert/strict'
import test from 'node:test'

import { familyOrderFor, familyTurnSuperseded, parseFamilyControl } from '../../src/lib/family-group'

test('family reply order is stable per turn and respects a direct recipient', () => {
  assert.deepEqual(familyOrderFor('turn-1', 'everyone'), familyOrderFor('turn-1', 'everyone'))
  assert.deepEqual(familyOrderFor('turn-1', 'star'), ['star'])
  assert.deepEqual(familyOrderFor('turn-1', 'baby'), ['baby'])
})

test('a waited actor can stay silent without leaving control text in chat', () => {
  assert.deepEqual(parseFamilyControl('[SILENT]'), { text: '[SILENT]', wait: false, silent: true })
  assert.deepEqual(parseFamilyControl('<silent/>'), { text: '[SILENT]', wait: false, silent: true })
  assert.deepEqual(parseFamilyControl('我还想听宝宝说。<wait_for_other/>'), {
    text: '我还想听宝宝说。', wait: true, silent: false,
  })
})

test('a new human turn cancels an older wait chain', () => {
  const messages = [
    { id: 'old', speaker: 'fire', timestamp: 10 },
    { id: 'star', speaker: 'star', timestamp: 20 },
    { id: 'new', speaker: 'fire', timestamp: 30 },
  ]
  assert.equal(familyTurnSuperseded(messages, 'old'), true)
  assert.equal(familyTurnSuperseded(messages.slice(0, 2), 'old'), false)
})
