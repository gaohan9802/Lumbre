import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AttemptLedger } from '../../services/cc-gateway/attempt-ledger.mjs'
import { ClaudeExecutor, classifyClaudeFailure, collectContextSnapshot } from '../../services/cc-gateway/claude-executor.mjs'
import { GatewayRuntime } from '../../services/cc-gateway/runtime.mjs'
import { assertGatewayDataDir } from '../../services/cc-gateway/storage.mjs'

function fixtureInput(overrides: Record<string, any> = {}) {
  return {
    idempotencyKey: 'turn:conversation-1:message-1',
    conversationId: 'conversation-1',
    prompt: 'sanitized test prompt',
    systemPrompt: 'You are Star.',
    model: 'sonnet',
    ...overrides,
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('context snapshot uses the latest real assistant request instead of aggregate turn usage', () => {
  const snapshot = collectContextSnapshot([
    { type: 'system', subtype: 'init', model: 'claude-sonnet-5' },
    { type: 'assistant', message: { usage: {
      input_tokens: 2,
      output_tokens: 24,
      cache_creation_input_tokens: 103,
      cache_read_input_tokens: 8635,
    } } },
    { type: 'result', usage: { input_tokens: 50_000, output_tokens: 5_000 } },
  ], 'sonnet', () => Date.parse('2026-09-07T12:00:00.000Z'))

  assert.deepEqual(snapshot, {
    usedTokens: 8740,
    maxTokens: 1_000_000,
    usedPercentage: 0.9,
    model: 'claude-sonnet-5',
    cacheReadTokens: 8635,
    cacheCreationTokens: 103,
    collectedAt: '2026-09-07T12:00:00.000Z',
    source: 'last_assistant_usage',
  })
})

test('subscription quota stays server-side, cached, and falls back to the last good reading', async () => {
  let now = Date.parse('2026-09-08T12:00:00.000Z')
  let calls = 0
  let fail = false
  let authorization = ''
  const runtime = new GatewayRuntime({
    ledger: { list: () => [
      { createdAt: '2026-09-08T11:30:00.000Z' },
      { createdAt: '2026-09-07T12:00:00.000Z' },
      { createdAt: '2026-09-01T12:00:00.000Z' },
    ] },
    executor: {},
    oauthToken: 'private-oauth-token',
    clock: () => now,
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      calls++
      authorization = String((init?.headers as Record<string, string>)?.authorization || '')
      if (fail) return new Response('{}', { status: 429 })
      return Response.json({
        five_hour: { utilization: 18.4, resets_at: '2026-09-08T16:00:00.000Z' },
        seven_day: { utilization: 7, resets_at: '2026-09-14T08:00:00.000Z' },
      })
    },
  })

  const first: any = await runtime.metrics('conversation-1')
  const cached: any = await runtime.metrics('conversation-1')
  assert.equal(calls, 1)
  assert.equal(authorization, 'Bearer private-oauth-token')
  assert.equal(first.quota.fiveHour.usedPercentage, 18.4)
  assert.equal(first.quota.sevenDay.usedPercentage, 7)
  assert.equal(first.quota.fiveHour.requestCount, 1)
  assert.equal(first.quota.sevenDay.requestCount, 2)
  assert.deepEqual(cached.quota, first.quota)
  assert.doesNotMatch(JSON.stringify(first), /private-oauth-token/)

  now += 5 * 60 * 1000 + 1
  fail = true
  const stale: any = await runtime.metrics('conversation-1')
  assert.equal(calls, 2)
  assert.equal(stale.quota.available, true)
  assert.equal(stale.quota.stale, true)
  assert.equal(stale.quota.fiveHour.usedPercentage, 18.4)
})

test('subscription quota refreshes before expiry and persists the full-scope login without exposing it', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-oauth-'))
  const credentialsPath = path.join(root, '.credentials.json')
  const now = Date.parse('2026-09-08T12:00:00.000Z')
  writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: {
    accessToken: 'expired-access-token',
    refreshToken: 'old-refresh-token',
    expiresAt: now + 5 * 60 * 1000,
    scopes: ['user:inference', 'user:profile'],
  } }), { mode: 0o600 })

  try {
    const runtime = new GatewayRuntime({
      ledger: { list: () => [] },
      executor: {},
      oauthToken: 'inference-only-token',
      oauthCredentialsPath: credentialsPath,
      clock: () => now,
      fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/v1/oauth/token')) {
          assert.deepEqual(JSON.parse(String(init?.body)), {
            grant_type: 'refresh_token',
            refresh_token: 'old-refresh-token',
            client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
            scope: 'user:inference user:profile',
          })
          return Response.json({
            access_token: 'fresh-access-token',
            refresh_token: 'fresh-refresh-token',
            expires_in: 28_800,
            scope: 'user:inference user:profile',
          })
        }
        assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer fresh-access-token')
        return Response.json({ five_hour: { utilization: 12 }, seven_day: { utilization: 3 } })
      },
    })

    const metrics: any = await runtime.metrics('conversation-1')
    const stored = JSON.parse(readFileSync(credentialsPath, 'utf8')).claudeAiOauth
    assert.equal(metrics.quota.available, true)
    assert.equal(metrics.quota.fiveHour.usedPercentage, 12)
    assert.equal(stored.accessToken, 'fresh-access-token')
    assert.equal(stored.refreshToken, 'fresh-refresh-token')
    assert.equal(stored.expiresAt, now + 28_800_000)
    assert.doesNotMatch(JSON.stringify(metrics), /access-token|refresh-token/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subscription quota retries a revoked access token once after refreshing it', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-oauth-revoked-'))
  const credentialsPath = path.join(root, '.credentials.json')
  const now = Date.parse('2026-09-08T12:00:00.000Z')
  writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: {
    accessToken: 'revoked-access-token',
    refreshToken: 'valid-refresh-token',
    expiresAt: now + 60 * 60 * 1000,
  } }), { mode: 0o600 })

  let usageCalls = 0
  try {
    const runtime = new GatewayRuntime({
      ledger: { list: () => [] },
      executor: {},
      oauthCredentialsPath: credentialsPath,
      clock: () => now,
      fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/v1/oauth/token')) return Response.json({
          access_token: 'fresh-access-token', refresh_token: 'fresh-refresh-token', expires_in: 28_800,
        })
        usageCalls++
        if (usageCalls === 1) return new Response('{}', { status: 401 })
        assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer fresh-access-token')
        return Response.json({ five_hour: { utilization: 9 }, seven_day: { utilization: 2 } })
      },
    })

    const metrics: any = await runtime.metrics('conversation-1')
    assert.equal(usageCalls, 2)
    assert.equal(metrics.quota.available, true)
    assert.equal(metrics.quota.fiveHour.usedPercentage, 9)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('subscription quota reports reauthentication when the refresh token is rejected', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-oauth-rejected-'))
  const credentialsPath = path.join(root, '.credentials.json')
  const now = Date.parse('2026-09-08T12:00:00.000Z')
  writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: {
    accessToken: 'expired-access-token',
    refreshToken: 'revoked-refresh-token',
    expiresAt: now - 1,
  } }), { mode: 0o600 })

  try {
    const runtime = new GatewayRuntime({
      ledger: { list: () => [] },
      executor: {},
      oauthCredentialsPath: credentialsPath,
      clock: () => now,
      fetchImpl: async () => new Response('{"error":"invalid_grant"}', { status: 400 }),
    })

    const metrics: any = await runtime.metrics('conversation-1')
    assert.equal(metrics.quota.available, false)
    assert.equal(metrics.quota.reason, 'oauth_reauth_required')
    assert.doesNotMatch(JSON.stringify(metrics), /access-token|refresh-token|invalid_grant/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('attempt ledger stores one durable task for repeated idempotency keys', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-ledger-'))
  try {
    const ledger = new AttemptLedger(root)
    const first = ledger.createOrGet(fixtureInput())
    const second = ledger.createOrGet(fixtureInput({ prompt: 'must not replace the first prompt' }))
    assert.equal(first.created, true)
    assert.equal(second.created, false)
    assert.equal(second.attempt.id, first.attempt.id)
    assert.equal(second.attempt.prompt, 'sanitized test prompt')
    assert.equal(second.attempt.systemPrompt, 'You are Star.')

    const stored = readFileSync(path.join(root, 'attempts', `${first.attempt.id}.json`), 'utf8')
    const index = readFileSync(path.join(root, 'idempotency-index.json'), 'utf8')
    assert.doesNotMatch(stored + index, /turn:conversation-1:message-1/)
    assert.equal((Number.parseInt((readFileSync(path.join(root, 'attempts', `${first.attempt.id}.json`), 'utf8').length.toString())) > 0), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a conversation accepts only one active turn while other conversations can queue', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-conversation-lock-'))
  const gate = deferred<void>()
  try {
    const runtime = new GatewayRuntime({
      ledger: new AttemptLedger(root),
      executor: { run: async () => {
        await gate.promise
        return { text: 'done', sessionId: 'session-1', usage: {} }
      } },
    })
    const first = runtime.submit(fixtureInput())
    assert.throws(() => runtime.submit(fixtureInput({ idempotencyKey: 'turn:conversation-1:message-2' })), /conversation_busy/)
    assert.doesNotThrow(() => runtime.submit(fixtureInput({
      idempotencyKey: 'turn:conversation-2:message-1', conversationId: 'conversation-2',
    })))
    gate.resolve()
    await runtime.waitForIdle()
    assert.equal(runtime.get(first.attempt!.id)?.status, 'completed')
  } finally {
    gate.resolve()
    rmSync(root, { recursive: true, force: true })
  }
})

test('result is durable before the completed event is published', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-runtime-'))
  try {
    const gate = deferred<void>()
    let calls = 0
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: { run: async ({ onText, onThinking, systemPrompt }: any) => {
        calls++
        assert.equal(systemPrompt, 'You are Star.')
        onThinking('想')
        onText('星')
        await gate.promise
        return { text: '星星在这里。', sessionId: '550e8400-e29b-41d4-a716-446655440000', usage: { output_tokens: 5 } }
      } },
    })
    const first = runtime.submit(fixtureInput())
    const repeated = runtime.submit(fixtureInput())
    assert.equal(first.attempt!.id, repeated.attempt!.id)
    assert.equal(repeated.reused, true)

    const completionSeen = deferred<void>()
    runtime.subscribe(first.attempt!.id, (event: any) => {
      if (event.type !== 'completed') return
      assert.equal(ledger.get(first.attempt!.id)?.result?.text, '星星在这里。')
      completionSeen.resolve()
    })
    gate.resolve()
    await runtime.waitForIdle()
    await completionSeen.promise
    assert.equal(calls, 1)
    assert.equal(runtime.get(first.attempt!.id)?.status, 'completed')
    assert.equal(runtime.get(first.attempt!.id)?.result?.text, '星星在这里。')
    assert.deepEqual(runtime.getEvents(first.attempt!.id)?.map((event: any) => event.type), ['queued', 'running', 'thinking', 'text', 'completed'])
    const stored = readFileSync(path.join(root, 'attempts', `${first.attempt!.id}.json`), 'utf8')
    const backup = readFileSync(path.join(root, 'attempts', `${first.attempt!.id}.json.bak`), 'utf8')
    assert.doesNotMatch(stored, /sanitized test prompt/)
    assert.doesNotMatch(backup, /sanitized test prompt/)
    assert.doesNotMatch(stored + backup, /You are Star/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('chat-only CC attempts keep the tool schema but deny tool calls', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-no-tools-'))
  try {
    let toolsEnabled: boolean | undefined
    let toolCallsAllowed: boolean | undefined
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: { run: async (input: any) => {
        toolsEnabled = input.toolsEnabled
        toolCallsAllowed = input.toolCallsAllowed
        return { text: '短回复', sessionId: '550e8400-e29b-41d4-a716-446655440000' }
      } },
    })
    runtime.submit({ ...fixtureInput(), toolsEnabled: true, toolCallsAllowed: false })
    await runtime.waitForIdle()
    assert.equal(toolsEnabled, true)
    assert.equal(toolCallsAllowed, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('explicit cancellation aborts the running child and records cancelled', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-cancel-'))
  try {
    const started = deferred<void>()
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: { run: ({ signal }: any) => new Promise((_resolve, reject) => {
        started.resolve()
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {
          code: 'cancelled', resumeSafe: true,
        })), { once: true })
      }) },
    })
    const submitted = runtime.submit(fixtureInput())
    await started.promise
    const requested = runtime.cancel(submitted.attempt!.id)
    assert.equal(requested?.cancelRequested, true)
    await runtime.waitForIdle()
    assert.equal(runtime.get(submitted.attempt!.id)?.status, 'cancelled')
    assert.equal(ledger.get(submitted.attempt!.id)?.resumeSafe, true)
    assert.equal(runtime.getEvents(submitted.attempt!.id)?.at(-1)?.type, 'cancelled')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime records whether a failed attempt can safely resume', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-safe-failure-'))
  try {
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: { run: async () => {
        throw Object.assign(new Error('private failure'), {
          code: 'exit_1', safeMessage: 'Claude Code request failed', resumeSafe: true,
        })
      } },
    })
    const submitted = runtime.submit(fixtureInput())
    await runtime.waitForIdle()
    assert.equal(runtime.get(submitted.attempt!.id)?.status, 'failed')
    assert.deepEqual(runtime.get(submitted.attempt!.id)?.error, {
      code: 'exit_1', message: 'Claude Code request failed', resumeSafe: true,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor exposes only a safe failure category', () => {
  assert.deepEqual(
    classifyClaudeFailure([], "The model 'claude-opus-5-5' does not exist or you do not have access to it. token=private", 'claude-opus-5-5'),
    { code: 'model_unavailable', message: 'Claude Code 当前账号暂时无法使用 Opus 5.5。' },
  )
  assert.deepEqual(
    classifyClaudeFailure([{ result: 'API Error: 429 rate_limit_error' }], 'private detail', 'claude-opus-5-5'),
    { code: 'rate_limited', message: 'Claude Code 当前受到额度或上游流量限制。' },
  )
  assert.deepEqual(
    classifyClaudeFailure([], 'Usage limit reached · resets at 8:50 PM', 'claude-opus-5-5'),
    { code: 'rate_limited', message: 'Claude Code 当前受到额度或上游流量限制。' },
  )
  assert.deepEqual(
    classifyClaudeFailure([], 'API Error: 400 {"error":{"message":"thinking.enabled conflicts with token sk-ant-abcdefghijklmnopqrstuvwxyz1234567890 at https://private.example"}}', 'claude-opus-5-5'),
    { code: 'request_invalid', message: 'Claude Code 400：thinking.enabled conflicts with token [redacted] at [url]' },
  )
  assert.deepEqual(
    classifyClaudeFailure([], 'API Error: 400 invalid_request_error: tools.17.input_schema contains an unsupported keyword', 'claude-opus-5-5'),
    { code: 'request_invalid', message: 'Claude Code 400：invalid_request_error: tools.17.input_schema contains an unsupported keyword' },
  )
  assert.deepEqual(classifyClaudeFailure([], 'token=private', 'claude-opus-5-5'), {
    code: 'cc_failed', message: 'Claude Code request failed',
  })
})

test('cache warm and archive summary fork the latest session without changing the parent attempt', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-warm-'))
  try {
    const calls: any[] = []
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: { run: async (input: any) => {
        calls.push(input)
        if (input.forkSession) return {
          text: '.', sessionId: '65b76b84-557d-4dad-a716-446655440001', transcriptRemoved: true,
          usage: { output_tokens: 1, cache_read_input_tokens: 8_635, cache_creation_input_tokens: 103 },
        }
        return { text: '星星在这里。', sessionId: '550e8400-e29b-41d4-a716-446655440000' }
      } },
    })
    runtime.submit(fixtureInput())
    await runtime.waitForIdle()
    assert.equal((await runtime.warm('conversation-1', 'claude-opus-5-5')).status, 'no_session')
    const result = await runtime.warm('conversation-1', 'sonnet')
    assert.equal(result.status, 'warmed')
    assert.equal(result.usage.cache_read_input_tokens, 8_635)
    assert.equal(result.transcriptRemoved, true)
    assert.equal(calls[1].resumeSessionId, '550e8400-e29b-41d4-a716-446655440000')
    assert.equal(calls[1].forkSession, true)
    assert.equal(calls[1].toolsEnabled, false)
    assert.equal(calls[1].cacheWarm, true)
    assert.equal(calls[1].model, 'sonnet')
    const summary = await runtime.summarize('conversation-1', 'sonnet', 'archive this day')
    assert.equal(summary.status, 'completed')
    assert.equal(summary.transcriptRemoved, true)
    assert.equal(calls[2].prompt, 'archive this day')
    assert.equal(calls[2].resumeSessionId, '550e8400-e29b-41d4-a716-446655440000')
    assert.equal(calls[2].forkSession, true)
    assert.equal(ledger.list().length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('manual compact resumes without tools and records a real compact boundary', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-compact-'))
  try {
    const calls: any[] = []
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    const checkpoint = { path: '/fixture/transcript.jsonl', size: 120, offset: 0, tailHash: 'before' }
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: {
        checkpointSession: () => checkpoint,
        restoreSession: () => true,
        run: async (input: any) => {
          calls.push(input)
          if (calls.length === 1) return {
            text: 'before', sessionId,
            context: { usedTokens: 121_000, maxTokens: 200_000, usedPercentage: 60.5 },
          }
          return {
            text: '', sessionId, compacted: true,
            context: { usedTokens: 38_000, maxTokens: 200_000, usedPercentage: 19 },
          }
        },
      },
    })
    const submitted = runtime.submit(fixtureInput())
    await runtime.waitForIdle()
    const result: any = await runtime.compact('conversation-1')
    assert.equal(result.status, 'compacted')
    assert.equal(result.before.usedTokens, 121_000)
    assert.equal(result.after.usedTokens, 38_000)
    assert.match(calls[1].prompt, /^\/compact /)
    assert.equal(calls[1].resumeSessionId, sessionId)
    assert.equal(calls[1].toolsEnabled, false)
    assert.equal(ledger.get(submitted.attempt!.id)?.result?.compacted, true)
    assert.equal(ledger.get(submitted.attempt!.id)?.result?.context?.usedTokens, 38_000)
    assert.equal(runtime.getEvents(submitted.attempt!.id)?.at(-1)?.type, 'manual_compacted')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('work compact preserves engineering state and keeps work mode', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-work-compact-'))
  try {
    const calls: any[] = []
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    const runtime = new GatewayRuntime({
      ledger: new AttemptLedger(root),
      executor: {
        checkpointSession: () => ({ path: '/fixture/work.jsonl', size: 1, offset: 0, tailHash: 'before' }),
        restoreSession: () => true,
        run: async (input: any) => {
          calls.push(input)
          return calls.length === 1
            ? { text: 'work', sessionId }
            : { text: '', sessionId, compacted: true }
        },
      },
    })
    runtime.submit(fixtureInput({ workMode: true }))
    await runtime.waitForIdle()
    assert.equal((await runtime.compact('conversation-1')).status, 'compacted')
    assert.equal(calls[1].workMode, true)
    assert.equal(calls[1].toolsEnabled, false)
    assert.match(calls[1].prompt, /changed and relevant files, git branch and state/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('manual compact restores the transcript when the CLI does not report compaction', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-compact-rollback-'))
  try {
    let calls = 0
    let restored = 0
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    const ledger = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger,
      executor: {
        checkpointSession: () => ({ path: '/fixture/transcript.jsonl', size: 120 }),
        restoreSession: () => { restored++; return true },
        run: async () => {
          calls++
          return calls === 1 ? { text: 'before', sessionId } : { text: 'not compacted', sessionId, compacted: false }
        },
      },
    })
    const submitted = runtime.submit(fixtureInput())
    await runtime.waitForIdle()
    assert.equal((await runtime.compact('conversation-1')).status, 'unsupported')
    assert.equal(restored, 1)
    assert.equal(ledger.get(submitted.attempt!.id)?.result?.compacted, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('restart restores an interrupted transcript and keeps queued work recoverable', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-restart-'))
  try {
    const first = new AttemptLedger(root)
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    const checkpoint = { path: '/fixture/transcript.jsonl', size: 42, offset: 0, tailHash: 'fixture' }
    const running = first.createOrGet(fixtureInput({ resumeSessionId: sessionId })).attempt
    first.markRunning(running.id, checkpoint)
    const queued = first.createOrGet(fixtureInput({ idempotencyKey: 'turn:conversation-1:message-2' })).attempt

    const afterRestart = new AttemptLedger(root)
    const runtime = new GatewayRuntime({
      ledger: afterRestart,
      executor: {
        restoreSession: (actualSessionId: string, actualCheckpoint: unknown) => {
          assert.equal(actualSessionId, sessionId)
          assert.deepEqual(actualCheckpoint, checkpoint)
          return true
        },
        run: async () => ({ text: 'recovered queue', sessionId }),
      },
    })
    runtime.recover()
    await runtime.waitForIdle()
    assert.equal(afterRestart.get(running.id)?.status, 'failed')
    assert.equal(afterRestart.get(running.id)?.error?.code, 'gateway_restarted')
    assert.equal(afterRestart.get(running.id)?.error?.resumeSafe, true)
    assert.equal(afterRestart.get(queued.id)?.status, 'completed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor keeps shell disabled and parses stream-json from a fixed binary', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-executor-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  fs.writeFileSync('observed.json', JSON.stringify({ args: process.argv.slice(2), input, env: Object.keys(process.env).sort() }))
  const id = '550e8400-e29b-41d4-a716-446655440000'
  console.log(JSON.stringify({ type: 'stream_event', session_id: id, event: { delta: { type: 'thinking_delta', thinking: '想一想' } } }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: id, event: { delta: { type: 'text_delta', text: '好' } } }))
  console.log(JSON.stringify({ type: 'result', result: '好', session_id: id, usage: { input_tokens: 2, output_tokens: 1 } }))
})
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const deltas: string[] = []
    const thoughts: string[] = []
    const executor = new ClaudeExecutor({ binary, workspace: root, env: {
      PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth',
      ANTHROPIC_API_KEY: 'must-not-pass', DATA_DIR: '/persistent',
    } })
    const result: any = await executor.run({
      prompt: 'hello', systemPrompt: 'You are Star.', model: 'sonnet', effort: 'high', resumeSessionId: '550e8400-e29b-41d4-a716-446655440000', signal: undefined,
      onText: (text: string) => deltas.push(text), onThinking: (text: string) => thoughts.push(text),
    })
    const observed = JSON.parse(readFileSync(path.join(root, 'observed.json'), 'utf8'))
    assert.equal(result.text, '好')
    assert.equal(result.compacted, false)
    assert.deepEqual(deltas, ['好'])
    assert.deepEqual(thoughts, ['想一想'])
    assert.equal(observed.args[observed.args.indexOf('--tools') + 1], '')
    assert.equal(observed.args.includes('--bare'), false)
    assert.equal(observed.args.includes('--safe-mode'), false)
    assert.equal(observed.args[observed.args.indexOf('--thinking-display') + 1], 'summarized')
    assert.equal(observed.args[observed.args.indexOf('--effort') + 1], 'high')
    assert.equal(observed.args[observed.args.indexOf('--system-prompt') + 1], 'You are Star.')
    assert.equal(observed.args[observed.args.indexOf('--resume') + 1], '550e8400-e29b-41d4-a716-446655440000')
    assert.equal(observed.args.some((arg: string) => /dangerously|Bash|Shell/.test(arg)), false)
    assert.equal(observed.env.includes('CLAUDE_CODE_OAUTH_TOKEN'), true)
    assert.equal(observed.env.includes('ANTHROPIC_API_KEY'), false)
    assert.equal(observed.env.includes('DATA_DIR'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor fixes Opus 4.6 max thinking at 32k without changing other model modes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-opus46-thinking-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync('observed-thinking.json', JSON.stringify(process.env))
setTimeout(() => {
  console.log(JSON.stringify({ type: 'result', result: 'ok', session_id: '550e8400-e29b-41d4-a716-446655440000', usage: { output_tokens: 1 } }))
}, 80)
`, { mode: 0o700 })
    chmodSync(binary, 0o700)

    const fixed = new ClaudeExecutor({
      binary, workspace: root, timeoutMs: 20,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
    })
    await fixed.run({ prompt: 'hello', model: 'claude-opus-4-6', effort: 'max' })
    let observed = JSON.parse(readFileSync(path.join(root, 'observed-thinking.json'), 'utf8'))
    assert.equal(observed.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, '1')
    assert.equal(observed.MAX_THINKING_TOKENS, '32000')

    const adaptive = new ClaudeExecutor({
      binary, workspace: root, timeoutMs: 500,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
    })
    await adaptive.run({ prompt: 'hello', model: 'claude-opus-5-5', effort: 'max' })
    observed = JSON.parse(readFileSync(path.join(root, 'observed-thinking.json'), 'utf8'))
    assert.equal(observed.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, undefined)
    assert.equal(observed.MAX_THINKING_TOKENS, undefined)

    await adaptive.run({ prompt: 'hello', model: 'claude-opus-4-6', effort: 'high' })
    observed = JSON.parse(readFileSync(path.join(root, 'observed-thinking.json'), 'utf8'))
    assert.equal(observed.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, undefined)
    assert.equal(observed.MAX_THINKING_TOKENS, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor records a compact boundary from its isolated session transcript', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-compact-detect-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const id = '550e8400-e29b-41d4-a716-446655440000'
process.stdin.resume()
process.stdin.on('end', () => {
  const directory = path.join(process.env.HOME, '.claude', 'projects', 'fixture')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, id + '.jsonl'), JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }) + '\\n')
  console.log(JSON.stringify({ type: 'result', result: 'still warm', session_id: id, usage: { output_tokens: 2 } }))
})
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({ binary, workspace: root, env: { PATH: process.env.PATH || '', HOME: root } })
    const result: any = await executor.run({ prompt: 'hello', model: 'sonnet', resumeSessionId: undefined, signal: undefined, onText: undefined })
    assert.equal(result.compacted, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor deletes only the disposable fork transcript after warming', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-fork-cleanup-'))
  try {
    const binary = path.join(root, 'fake-claude')
    const parent = '550e8400-e29b-41d4-a716-446655440000'
    const fork = '65b76b84-557d-4dad-a716-446655440001'
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const directory = path.join(process.env.HOME, '.claude', 'projects', 'fixture')
fs.mkdirSync(directory, { recursive: true })
fs.writeFileSync(path.join(directory, '${parent}.jsonl'), 'parent\\n')
fs.writeFileSync(path.join(directory, '${fork}.jsonl'), 'fork\\n')
console.log(JSON.stringify({ type: 'result', result: '.', session_id: '${fork}', usage: { output_tokens: 1, cache_read_input_tokens: 5000 } }))
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({ binary, workspace: root, env: { PATH: process.env.PATH || '', HOME: root } })
    const result: any = await executor.run({ prompt: 'warm', model: 'sonnet', resumeSessionId: parent, forkSession: true, toolsEnabled: false })
    assert.equal(result.transcriptRemoved, true)
    assert.equal(existsSync(path.join(root, '.claude', 'projects', 'fixture', `${parent}.jsonl`)), true)
    assert.equal(existsSync(path.join(root, '.claude', 'projects', 'fixture', `${fork}.jsonl`)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor loads only the fixed Lumbre MCP and durably forwards its tool event', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-tools-executor-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const config = JSON.parse(args[args.indexOf('--mcp-config') + 1])
const contextFile = config.mcpServers.lumbre.args[1]
const context = JSON.parse(fs.readFileSync(contextFile, 'utf8'))
fs.writeFileSync('observed-tools.json', JSON.stringify({ args, env: process.env, contextFile, context: { source: context.source, secretPresent: !!context.bridgeSecret } }))
fs.appendFileSync(context.eventFile, JSON.stringify({ name: 'read_period', input: {}, result: '{"ok":true}', error: false }) + '\\n')
const id = '550e8400-e29b-41d4-a716-446655440000'
console.log(JSON.stringify({ type: 'result', result: '看过了', session_id: id, usage: { output_tokens: 2 } }))
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const toolCalls: any[] = []
    const executor = new ClaudeExecutor({
      binary,
      workspace: root,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
      toolBridge: { url: 'https://lumbre.example/api/internal/cc-tools', secret: 'tool-bridge-secret-with-32-characters', maxCalls: 20 },
      toolEventsDir: path.join(root, 'tool-events'),
    })
    await executor.run({
      prompt: 'hello', model: 'sonnet', resumeSessionId: undefined, signal: undefined,
      attemptId: '123e4567-e89b-42d3-a456-426614174000', conversationId: 'conversation-1',
      onText: undefined, onToolCall: (event: any) => toolCalls.push(event),
    })
    const observed = JSON.parse(readFileSync(path.join(root, 'observed-tools.json'), 'utf8'))
    assert.equal(observed.args[observed.args.indexOf('--tools') + 1], '')
    assert.equal(observed.args[observed.args.indexOf('--allowedTools') + 1], 'mcp__lumbre__*')
    assert.equal(observed.args[observed.args.indexOf('--max-turns') + 1], '24')
    assert.match(observed.args[observed.args.indexOf('--mcp-config') + 1], /lumbre-mcp-server\.mjs/)
    assert.equal(observed.env.LUMBRE_CC_TOOL_BRIDGE_SECRET, undefined)
    assert.equal(observed.env.LUMBRE_CC_TOOL_BRIDGE_URL, undefined)
    assert.deepEqual(observed.context, { source: 'chat', secretPresent: true })
    assert.equal(existsSync(observed.contextFile), false)
    assert.deepEqual(toolCalls.map(call => call.name), ['read_period'])
    assert.equal(observed.args.some((arg: string) => /dangerously|Bash|Shell|Read|Write|Edit/.test(arg)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor keeps the normal MCP schema while marking chat-only calls denied', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-tools-denied-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const config = JSON.parse(args[args.indexOf('--mcp-config') + 1])
const context = JSON.parse(fs.readFileSync(config.mcpServers.lumbre.args[1], 'utf8'))
fs.writeFileSync('observed-denied.json', JSON.stringify({ args, env: process.env, denied: context.toolCallsDenied }))
console.log(JSON.stringify({ type: 'result', result: '只聊天', session_id: '550e8400-e29b-41d4-a716-446655440000', usage: { output_tokens: 2 } }))
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({
      binary,
      workspace: root,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
      toolBridge: { url: 'https://lumbre.example/api/internal/cc-tools', secret: 'tool-bridge-secret-with-32-characters', maxCalls: 20 },
      toolEventsDir: path.join(root, 'tool-events'),
    })
    await executor.run({
      prompt: 'hello', model: 'sonnet', toolsEnabled: true, toolCallsAllowed: false,
      attemptId: '123e4567-e89b-42d3-a456-426614174000', conversationId: 'conversation-1',
    })
    const observed = JSON.parse(readFileSync(path.join(root, 'observed-denied.json'), 'utf8'))
    assert.equal(observed.args[observed.args.indexOf('--allowedTools') + 1], 'mcp__lumbre__*')
    assert.match(observed.args[observed.args.indexOf('--mcp-config') + 1], /lumbre-mcp-server\.mjs/)
    assert.equal(observed.env.LUMBRE_CC_TOOL_DENY, undefined)
    assert.equal(observed.denied, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor preserves UTF-8 tool events split between polling reads', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-tool-utf8-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const config = JSON.parse(args[args.indexOf('--mcp-config') + 1])
const context = JSON.parse(fs.readFileSync(config.mcpServers.lumbre.args[1], 'utf8'))
const event = Buffer.from(JSON.stringify({ name: 'read_period', input: {}, result: '中文🙂', error: false }) + '\\n')
const split = event.indexOf(Buffer.from('中')) + 1
fs.appendFileSync(context.eventFile, event.subarray(0, split))
setTimeout(() => {
  fs.appendFileSync(context.eventFile, event.subarray(split))
  console.log(JSON.stringify({ type: 'result', result: 'ok', session_id: '550e8400-e29b-41d4-a716-446655440000', usage: { output_tokens: 1 } }))
}, 250)
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const toolCalls: any[] = []
    const executor = new ClaudeExecutor({
      binary,
      workspace: root,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
      toolBridge: { url: 'https://lumbre.example/api/internal/cc-tools', secret: 'tool-bridge-secret-with-32-characters', maxCalls: 20 },
      toolEventsDir: path.join(root, 'tool-events'),
    })
    await executor.run({
      prompt: 'hello', model: 'sonnet', attemptId: '123e4567-e89b-42d3-a456-426614174000',
      conversationId: 'conversation-1', onToolCall: (event: any) => toolCalls.push(event),
    })
    assert.equal(toolCalls[0].result, '中文🙂')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor times out only after inactivity, not total generation time', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-idle-timeout-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
let chunks = 1
console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: '1' } } }))
const timer = setInterval(() => {
  chunks++
  console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: String(chunks) } } }))
  if (chunks === 3) {
    clearInterval(timer)
    console.log(JSON.stringify({ type: 'result', result: '123', session_id: '550e8400-e29b-41d4-a716-446655440000', usage: { output_tokens: 3 } }))
  }
}, 600)
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({
      binary, workspace: root, timeoutMs: 1000,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
    })
    const result: any = await executor.run({
      prompt: 'hello', model: 'sonnet', resumeSessionId: '550e8400-e29b-41d4-a716-446655440000',
    })
    assert.equal(result.text, '123')
    assert.equal(result.sessionId, '550e8400-e29b-41d4-a716-446655440000')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor rolls back a failed resumed turn so the session remains reusable', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-failed-resume-'))
  try {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000'
    const transcriptDir = path.join(root, '.claude', 'projects', 'fixture')
    const transcript = path.join(transcriptDir, `${sessionId}.jsonl`)
    const original = '{"type":"assistant","message":"kept"}\n'
    mkdirSync(transcriptDir, { recursive: true })
    writeFileSync(transcript, original)
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(transcript)}, '{"type":"user","message":"failed turn"}\\n')
console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'partial' } } }))
process.exit(1)
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({
      binary, workspace: root,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
    })
    await assert.rejects(
      executor.run({ prompt: 'hello', model: 'sonnet', resumeSessionId: sessionId }),
      (error: any) => error?.code === 'exit_1' && error?.resumeSafe === true,
    )
    assert.equal(readFileSync(transcript, 'utf8'), original)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor cache warm loads the normal tool schema in deny-call mode', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-tools-warm-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const config = JSON.parse(args[args.indexOf('--mcp-config') + 1])
const contextFile = config.mcpServers.lumbre.args[1]
const context = JSON.parse(fs.readFileSync(contextFile, 'utf8'))
fs.writeFileSync('observed-warm.json', JSON.stringify({ args, env: process.env, contextFile, context: { cacheWarm: context.cacheWarm, eventFile: context.eventFile } }))
console.log(JSON.stringify({ type: 'result', result: '.', session_id: '65b76b84-557d-4dad-a716-446655440001', usage: { output_tokens: 1 } }))
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({
      binary,
      workspace: root,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
      toolBridge: { url: 'https://lumbre.example/api/internal/cc-tools', secret: 'tool-bridge-secret-with-32-characters', maxCalls: 20 },
      toolEventsDir: path.join(root, 'tool-events'),
    })
    await executor.run({
      prompt: 'warm', model: 'sonnet', resumeSessionId: '550e8400-e29b-41d4-a716-446655440000',
      forkSession: true, toolsEnabled: false, cacheWarm: true, conversationId: 'conversation-1',
    })
    const observed = JSON.parse(readFileSync(path.join(root, 'observed-warm.json'), 'utf8'))
    assert.equal(observed.args[observed.args.indexOf('--allowedTools') + 1], 'mcp__lumbre__*')
    assert.match(observed.args[observed.args.indexOf('--mcp-config') + 1], /lumbre-mcp-server\.mjs/)
    assert.equal(observed.env.LUMBRE_CC_CACHE_WARM, undefined)
    assert.equal(observed.context.cacheWarm, true)
    assert.match(path.basename(observed.context.eventFile), /^[0-9a-f-]{36}\.jsonl$/)
    assert.equal(existsSync(observed.contextFile), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor opens native tools only inside a mounted worktree', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-workspace-'))
  const work = path.join(root, 'work')
  mkdirSync(work, { recursive: true })
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync('work-observed.json', JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))
console.log(JSON.stringify({ type: 'result', result: 'ok', session_id: '550e8400-e29b-41d4-a716-446655440000' }))
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({ binary, workspace: root, workWorkspace: work, env: { PATH: process.env.PATH || '', HOME: root } })
    await assert.rejects(executor.run({ prompt: 'inspect', model: 'sonnet', workMode: true }), (error: any) => error?.code === 'work_workspace_unavailable')
    mkdirSync(path.join(work, '.git'))
    await executor.run({ prompt: 'inspect', model: 'sonnet', workMode: true })
    const observed = JSON.parse(readFileSync(path.join(work, 'work-observed.json'), 'utf8'))
    assert.equal(observed.cwd, realpathSync(work))
    assert.match(observed.args[observed.args.indexOf('--tools') + 1], /Read.*Bash.*Edit/)
    assert.equal(observed.args.includes('mcp__lumbre__*'), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Claude executor rejects unsafe tool context before creating an event file', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-tools-context-'))
  try {
    const executor = new ClaudeExecutor({
      binary: path.join(root, 'must-not-run'),
      workspace: root,
      env: { PATH: process.env.PATH || '', HOME: root, CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' },
      toolBridge: { url: 'https://lumbre.example/api/internal/cc-tools', secret: 'tool-bridge-secret-with-32-characters', maxCalls: 20 },
      toolEventsDir: path.join(root, 'tool-events'),
    })
    await assert.rejects(
      executor.run({
        prompt: 'hello', model: 'sonnet', attemptId: '../escape', conversationId: 'conversation-1',
      }),
      (error: any) => error?.code === 'invalid_tool_context',
    )
    assert.equal(existsSync(path.join(root, 'escape.jsonl')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude executor stops safely when a streamed event cannot be persisted', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-persist-failure-'))
  try {
    const binary = path.join(root, 'fake-claude')
    writeFileSync(binary, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'not durable' } } }))
setInterval(() => {}, 1000)
process.on('SIGTERM', () => process.exit(0))
`, { mode: 0o700 })
    chmodSync(binary, 0o700)
    const executor = new ClaudeExecutor({ binary, workspace: root, env: { PATH: process.env.PATH || '', HOME: root } })
    await assert.rejects(
      executor.run({ prompt: 'hello', model: 'sonnet', resumeSessionId: undefined, signal: undefined, onText: () => { throw new Error('disk unavailable') } }),
      (error: any) => error?.code === 'event_persist_failed',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gateway refuses the Lumbre production volume', () => {
  assert.throws(() => assertGatewayDataDir('relative/data'), /absolute/)
  assert.throws(() => assertGatewayDataDir('/persistent'), /must not use/)
  assert.throws(() => assertGatewayDataDir('/persistent/cc'), /must not use/)
  assert.equal(assertGatewayDataDir('/gateway-data'), '/gateway-data')
})

test('corrupt attempt data fails closed instead of creating a duplicate task', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-corrupt-'))
  try {
    const ledger = new AttemptLedger(root)
    const created = ledger.createOrGet(fixtureInput()).attempt
    writeFileSync(path.join(root, 'attempts', `${created.id}.json`), '{broken', 'utf8')
    assert.throws(() => new AttemptLedger(root), /JSON/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
