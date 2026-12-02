import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = mkdtempSync(path.join(tmpdir(), 'lumbre-wake-storage-'))
process.env.DATA_DIR = root
let wake: typeof import('../../src/server/autowake')
let repository: typeof import('../../src/server/data/repositories/wake')
let memory: typeof import('../../src/server/star-memory')

before(async () => {
  wake = await import('../../src/server/autowake')
  repository = await import('../../src/server/data/repositories/wake')
  memory = await import('../../src/server/star-memory')
})
after(() => {
  memory.closeStarMemoryDatabase()
  rmSync(root, { recursive: true, force: true })
})

test('wake configuration preserves behavior and serializes settings', () => {
  assert.equal(wake.loadWakeConfig().enabled, false)
  const updated = wake.updateWakeSettings({ enabled: true, sessionId: 'fixture-session', pushEnabled: true })
  assert.equal(updated.enabled, true)
  assert.deepEqual(updated.wakeSessionIds, ['fixture-session'])
  assert.equal(updated.day.enabled, true)
  assert.equal(updated.night.enabled, true)
  const alarm = wake.scheduleWake(Date.now() + 60_000, 'fixture alarm', 'fixture-session')
  assert.equal(wake.loadWakeConfig().alarms?.some(value => value.at === alarm.at), true)
  assert.equal(alarm.sessionId, 'fixture-session')
  assert.equal(alarm.source, 'human')
  assert.equal(updated.special.earliestTime, '05:30')
})

test('legacy main and Opus 5.5 cache slots migrate into per-window settings', () => {
  const file = path.join(root, 'wake-config.json')
  writeFileSync(file, JSON.stringify({
    sessionId: 'legacy-main',
    warmCache: { enabled: true, lastSuccessAt: 42, status: 'warmed' },
    opus55WarmCache: { enabled: true, sessionId: 'legacy-55', lastSuccessAt: 84, status: 'warmed' },
  }), 'utf8')
  const migrated = wake.loadWakeConfig()
  assert.deepEqual(migrated.wakeSessionIds, ['legacy-main'])
  assert.equal(migrated.warmCaches['legacy-main'].lastSuccessAt, 42)
  assert.equal(migrated.warmCaches['legacy-55'].lastSuccessAt, 84)
  wake.saveWakeConfig(migrated)
})

test('wake generation follows the selected window prompt, profile, model and effort', () => {
  const cfg = {
    systemPrompt: '默认 SP',
    ccOpus46OutputStyle: '星星本色',
    ccOpus55SystemPrompt: '默认 5.5 SP',
    activeProfileId: 'p1',
    model: 'm1',
    ccEffort: 'high',
    apiProfiles: [
      { id: 'p1', defaultModel: 'm1', models: [{ id: 'm1' }] },
      { id: 'p2', defaultModel: 'm2-default', models: [{ id: 'm2' }] },
    ],
  }
  const session = {
    ccModel: 'claude-opus-5-5',
    windowConfig: { systemPrompt: '本窗 SP', apiProfileId: 'p2', apiModelId: 'm2', ccEffort: 'max' },
  }
  const api = wake.resolveWakeGenerationConfig(session, cfg, 'api')
  assert.equal(api.systemPrompt, '本窗 SP')
  assert.equal(api.modelOverride, 'm2')
  assert.deepEqual(api.apiProfile, { profileId: 'p2', modelId: 'm2' })
  assert.equal(api.ccEffort, 'max')

  const cc = wake.resolveWakeGenerationConfig(session, cfg, 'claude-code')
  assert.match(cc.systemPrompt || '', /本窗 SP/)
  assert.doesNotMatch(cc.systemPrompt || '', /默认 SP/)
  assert.equal(cc.ccEffort, 'max')
  assert.equal(cc.ccOutputStyle, '星星本色')
})

test('independent wake rules clamp settings and wake_me bypasses recent activity', () => {
  const now = Date.parse('2026-09-07T10:00:00.000Z')
  const updated = wake.updateWakeSettings({
    sessionId: 'fixture-session',
    day: { enabled: true, intervalHours: 99 },
    night: { enabled: false, intervalHours: 0 },
    random: { enabled: true, timesPerDay: 99 },
    inactivity: { enabled: true, afterHours: 0 },
    wakeSession: { sessionId: 'fixture-session', enabled: true },
    warmCacheSession: { sessionId: 'fixture-session', enabled: true },
  })
  assert.equal(updated.day.intervalHours, 12)
  assert.equal(updated.night.intervalHours, 1)
  assert.equal(updated.random.timesPerDay, 8)
  assert.equal(updated.inactivity.afterHours, 1)
  assert.equal(updated.warmCaches['fixture-session'].enabled, true)

  const changed = wake.updateWakeSettings({ wakeSession: { sessionId: 'second-session', enabled: true }, warmCacheSession: { sessionId: 'second-session', enabled: true } })
  assert.deepEqual(changed.wakeSessionIds.slice().sort(), ['fixture-session', 'second-session'])
  assert.equal(changed.warmCaches['second-session'].lastSuccessAt, 0)

  const rejected = wake.updateWakeSettings({ warmCacheSession: { sessionId: '__proto__', enabled: true } })
  assert.equal(Object.hasOwn(rejected.warmCaches, '__proto__'), false)

  const alarm = { at: now - 1, note: 'forced fixture' }
  const decision = wake.decideWake({
    ...updated,
    wakeSessionIds: ['fixture-session', 'second-session'],
    lastActivityAt: now - 5 * 60_000,
    alarms: [alarm],
  }, now)
  assert.equal(decision.trigger, 'alarm')
  assert.equal(decision.alarm, alarm)
  assert.deepEqual(decision.sessionIds, ['fixture-session'])

  const ordinary = wake.decideWake({
    ...changed,
    day: { enabled: false, intervalHours: 12 },
    night: { enabled: false, intervalHours: 1 },
    random: { enabled: false, timesPerDay: 1, day: '', times: [] },
    inactivity: { enabled: true, afterHours: 1, handledActivityAt: 0 },
    lastActivityAt: now - 2 * 60 * 60 * 1000,
    alarms: [],
  }, now)
  assert.equal(ordinary.trigger, 'inactivity')
  assert.deepEqual(ordinary.sessionIds, ['fixture-session', 'second-session'])
})

test('inactivity fires once per quiet period and random times survive refreshes', () => {
  const now = Date.parse('2026-09-07T10:00:00.000Z')
  const config = wake.updateWakeSettings({
    wakeSession: { sessionId: 'fixture-session', enabled: true },
    day: { enabled: false },
    night: { enabled: false },
    random: { enabled: true, timesPerDay: 3 },
    inactivity: { enabled: true, afterHours: 2 },
  })
  const quietAt = now - 3 * 60 * 60 * 1000
  const due = wake.decideWake({ ...config, lastActivityAt: quietAt, alarms: [], inactivity: { ...config.inactivity, handledActivityAt: 0 } }, now)
  assert.equal(due.trigger, 'inactivity')
  const handled = wake.decideWake({ ...config, lastActivityAt: quietAt, alarms: [], inactivity: { ...config.inactivity, handledActivityAt: quietAt } }, now)
  assert.equal(handled.should, false)

  const first = wake.refreshWakeSchedule(now)
  const second = wake.refreshWakeSchedule(now + 30_000)
  assert.equal(first.random.times.length, 3)
  assert.deepEqual(second.random.times, first.random.times)
  assert.equal(first.random.times.every(value => value > now), true)
})

test('a due special alarm is postponed while generation is busy', () => {
  const alarm = wake.scheduleWake(Date.now() + 60_000, 'busy alarm fixture')
  wake.postponeWakeAlarmWhileBusy(alarm)
  const postponed = wake.loadWakeConfig().alarms?.find(value => value.note === alarm.note)
  assert.ok(postponed)
  assert.ok(postponed.at > alarm.at)
})

test('a completed daily compact schedules one editable special wake', () => {
  const now = Date.parse('2099-01-02T05:10:00+01:00')
  wake.updateWakeSettings({ special: { enabled: true, earliestTime: '05:30', prompt: '醒来看看家里。' } })
  const alarm = wake.schedulePostCompactWake({ day: '2099-01-01', conversationId: 'fixture-session' }, now)
  assert.ok(alarm)
  assert.equal(alarm.at, Date.parse('2099-01-02T05:30:00+01:00'))
  assert.equal(alarm.source, 'human')
  assert.equal(alarm.kind, 'post-compact')
  const decision = wake.decideWake({ ...wake.loadWakeConfig(), alarms: [alarm] }, alarm.at)
  assert.equal(decision.reason, '醒来看看家里。')
  assert.deepEqual(decision.sessionIds, ['fixture-session'])

  const late = wake.schedulePostCompactWake({ day: '2099-01-01', conversationId: 'late-session' }, Date.parse('2099-01-02T06:00:00+01:00'))
  assert.equal(late?.at, Date.parse('2099-01-02T06:00:01+01:00'))

  assert.equal(wake.updateWakeSettings({ special: { earliestTime: '99:99' } }).special.earliestTime, '05:30')

  wake.updateWakeSettings({ special: { enabled: false } })
  assert.equal(wake.schedulePostCompactWake({ day: '2099-01-01', conversationId: 'fixture-session' }, now), null)
})

test('the pre-compact diary wake runs before the 05:00 archive and only once per day', () => {
  const current = wake.loadWakeConfig().special.preCompact
  const config = wake.updateWakeSettings({
    sessionId: 'fixture-session',
    special: { preCompact: { ...current, enabled: true, time: '04:30', prompt: '先写压缩前日记。', lastRunDay: '' } },
  })
  const before = Date.parse('2099-01-02T04:00:00+01:00')
  const isolated = { ...config, alarms: [] }
  const scheduled = wake.nextWakeSchedule(isolated, before).alarm
  assert.equal(scheduled?.at, Date.parse('2099-01-02T04:30:00+01:00'))
  assert.equal(scheduled?.kind, 'pre-compact-diary')

  const due = wake.decideWake(isolated, Date.parse('2099-01-02T05:00:00+01:00'))
  assert.equal(due.reason, '先写压缩前日记。')
  assert.deepEqual(due.sessionIds, ['fixture-session'])
  assert.equal(wake.preCompactDiaryDue(isolated, Date.parse('2099-01-02T05:00:00+01:00')), true)

  const backedOff = wake.decideWake({ ...isolated, nextRetryAt: Date.parse('2099-01-02T05:10:00+01:00') }, Date.parse('2099-01-02T05:00:00+01:00'))
  assert.equal(backedOff.reason, 'failure_backoff')
  assert.equal(backedOff.should, false)

  const completed = wake.updateWakeSettings({
    special: { preCompact: { ...config.special.preCompact, lastRunDay: '2099-01-02' } },
  })
  assert.equal(wake.preCompactDiaryDue({ ...completed, alarms: [] }, Date.parse('2099-01-02T05:01:00+01:00')), false)
  assert.equal(wake.nextWakeSchedule({ ...completed, alarms: [] }, Date.parse('2099-01-02T05:01:00+01:00')).alarm?.at, Date.parse('2099-01-03T04:30:00+01:00'))
})

test('enabling the pre-compact diary after its time starts tomorrow instead of catching up immediately', () => {
  const after = Date.parse('2099-01-02T21:00:00+01:00')
  wake.updateWakeSettings({ special: { preCompact: { ...wake.loadWakeConfig().special.preCompact, enabled: false } } }, after)
  const enabled = wake.updateWakeSettings({
    sessionId: 'fixture-session',
    special: { preCompact: { ...wake.loadWakeConfig().special.preCompact, enabled: true, time: '04:30', lastRunDay: '' } },
  }, after)
  assert.equal(enabled.special.preCompact.lastRunDay, '2099-01-02')
  assert.equal(wake.preCompactDiaryDue(enabled, after), false)
  assert.equal(wake.nextWakeSchedule({ ...enabled, alarms: [] }, after).alarm?.at, Date.parse('2099-01-03T04:30:00+01:00'))

  const before = Date.parse('2099-01-03T04:00:00+01:00')
  wake.updateWakeSettings({ special: { preCompact: { ...enabled.special.preCompact, enabled: false } } }, before)
  const nextMorning = wake.updateWakeSettings({
    special: { preCompact: { ...wake.loadWakeConfig().special.preCompact, enabled: true, lastRunDay: '2099-01-02' } },
  }, before)
  assert.equal(wake.nextWakeSchedule({ ...nextMorning, alarms: [] }, before).alarm?.at, Date.parse('2099-01-03T04:30:00+01:00'))
})

test('corrupt wake configuration is backed up before recovery', () => {
  const file = path.join(root, 'wake-config.json')
  writeFileSync(file, '{broken wake config', 'utf8')
  wake.updateWakeSettings({ enabled: true })
  assert.equal(readFileSync(`${file}.bak`, 'utf8'), '{broken wake config')
  assert.equal(wake.loadWakeConfig().enabled, true)
})

test('wake logs append under lock, filter malformed entries, and retain the latest 200', () => {
  repository.appendWakeLogData(null)
  for (let index = 0; index < 205; index += 1) {
    repository.appendWakeLogData({ id: `log-${index}`, timestamp: index })
  }
  const logs = wake.loadWakeLogs()
  assert.equal(logs.length, 200)
  assert.equal(logs.at(-1)?.id, 'log-204')
  assert.equal(existsSync(path.join(root, 'wake-logs.json.bak')), true)
})

test('wake lease is exclusive and only its owner can release it', () => {
  assert.equal(repository.acquireWakeLeaseData('owner-one', 60_000), true)
  assert.equal(repository.acquireWakeLeaseData('owner-two', 60_000), false)
  repository.releaseWakeLeaseData('wrong-owner')
  assert.equal(repository.acquireWakeLeaseData('owner-two', 60_000), false)
  repository.releaseWakeLeaseData('owner-one')
  assert.equal(repository.acquireWakeLeaseData('owner-two', 60_000), true)
  repository.releaseWakeLeaseData('owner-two')
})

test('wake configuration keeps all alarms from concurrent processes', async () => {
  const worker = fileURLToPath(new URL('../fixtures/state-store-worker.ts', import.meta.url))
  const childRoot = path.join(root, 'concurrent')

  await Promise.all(Array.from({ length: 4 }, (_, index) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker, 'wake', '10', String(index)], {
      env: { ...process.env, DATA_DIR: childRoot },
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`)))
  })))

  const saved = JSON.parse(readFileSync(path.join(childRoot, 'wake-config.json'), 'utf8'))
  assert.equal(saved.alarms.length, 40)
  assert.equal(new Set(saved.alarms.map((alarm: any) => alarm.note)).size, 40)
})

test('wake maintenance reuses web push and respects the 24-hour review reminder window', async () => {
  memory.createMemoryCandidate({
    type: 'durable_fact',
    summary: '一条等待小火审核的候选。',
    sources: [{ kind: 'manual', actor: 'star', label: '星星手动加入' }],
  }, 'star', 'fire')
  const deliveries: string[][] = []
  const deliver = async (messages: string[]) => {
    deliveries.push(messages)
    return { sent: 1, failed: 0, subscriptions: 1, errors: [] }
  }
  const first = await wake.runStarMemoryMaintenance(deliver as any, Date.parse('2026-10-06T10:00:00.000Z'))
  const second = await wake.runStarMemoryMaintenance(deliver as any, Date.parse('2026-10-06T10:01:00.000Z'))
  assert.equal(first.reminded, true)
  assert.equal(second.reminded, false)
  assert.equal(deliveries.length, 1)
  assert.match(deliveries[0][0], /1 条候选记忆/)
})
