import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import test, { after, before } from 'node:test'

const root = mkdtempSync(path.join(tmpdir(), 'lumbre-cc-tool-bridge-'))
const secret = 'cc-tool-bridge-fixture-secret-000000000'
process.env.DATA_DIR = root
process.env.LUMBRE_AUTH_SECRET = 'cc-tool-confirmation-fixture-secret'
process.env.LUMBRE_CC_TOOL_BRIDGE_SECRET = secret

let NextRequest: typeof import('next/server').NextRequest
let route: typeof import('../../src/app/api/internal/cc-tools/route')
let journal: typeof import('../../src/server/diary-store')
let guestbook: typeof import('../../src/server/guestbook-store')
let chatSync: typeof import('../../src/server/chat-sync')

before(async () => {
  ;({ NextRequest } = await import('next/server'))
  route = await import('../../src/app/api/internal/cc-tools/route')
  journal = await import('../../src/server/diary-store')
  guestbook = await import('../../src/server/guestbook-store')
  chatSync = await import('../../src/server/chat-sync')
})
after(() => rmSync(root, { recursive: true, force: true }))

function authHeaders(extra: Record<string, string> = {}) {
  return { authorization: `Bearer ${secret}`, ...extra }
}

test('internal bridge exposes only registered Lumbre chat tools behind its own secret', async () => {
  const unauthorized = await route.GET(new NextRequest('http://lumbre.test/api/internal/cc-tools?session_id=conversation-1'))
  assert.equal(unauthorized.status, 401)

  const response = await route.GET(new NextRequest('http://lumbre.test/api/internal/cc-tools?session_id=conversation-1', {
    headers: authHeaders(),
  }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(body.tools.length, 86)
  assert.equal(body.tools.some((tool: any) => tool.name === 'read_study_notebook'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'respond_study_notebook'), true)
  const studyWriter = body.tools.find((tool: any) => tool.name === 'respond_study_notebook')
  assert.deepEqual(studyWriter.inputSchema.properties.action.enum, ['answer', 'comment', 'create_field', 'create_section', 'create_note', 'append'])
  assert.equal(studyWriter.inputSchema.properties.action.enum.some((action: string) => ['edit', 'move', 'archive', 'delete'].includes(action)), false)
  assert.equal(body.tools.some((tool: any) => ['Bash', 'Shell', 'Read', 'Write', 'Edit'].includes(tool.name)), false)
  assert.equal(body.tools.some((tool: any) => tool.name === 'read_diary'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'reply_guestbook'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'write_opening_message'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'read_opening_message'), false)
  assert.equal(body.tools.some((tool: any) => tool.name === 'read_future_letter'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'append_future_letter'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'read_fire_dictionary'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'create_fire_dictionary_entry'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'list_stickers'), false)
  assert.equal(body.tools.some((tool: any) => tool.name === 'send_sticker'), false)
  assert.equal(body.tools.some((tool: any) => tool.name === 'cedar_play'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'nursery'), true)
  assert.equal(body.tools.some((tool: any) => tool.name === 'view_home_camera'), true)
})

test('bridge reuses Lumbre policy, hides confirmation tokens from Claude and keeps them for the UI', async () => {
  const message = guestbook.writeGuestbookMessage('star', 'CC bridge red confirmation fixture')
  const response = await route.POST(new NextRequest('http://lumbre.test/api/internal/cc-tools', {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session_id: 'conversation-1',
      name: 'delete_guestbook_message',
      input: { message_id: message.id },
    }),
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  const pending = JSON.parse(body.result)
  assert.equal(pending.code, 'CONFIRMATION_REQUIRED')
  assert.equal(typeof pending.confirmation.token, 'string')
  assert.doesNotMatch(JSON.stringify(body.content), new RegExp(pending.confirmation.token))
  assert.equal(guestbook.readGuestbook().messages.some(item => item.id === message.id), true)
})

test('view_foto can load the exact image attached to the current CC conversation', async () => {
  const image = 'data:image/png;base64,aGVsbG8='
  chatSync.upsertSyncSessionMessage('conversation-image', {
    id: 'message-image', role: 'user', content: '看看这个', images: [image], timestamp: Date.now(),
  })
  const response = await route.POST(new NextRequest('http://lumbre.test/api/internal/cc-tools', {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session_id: 'conversation-image',
      name: 'view_foto',
      input: { message_id: 'message-image', image_index: 0 },
    }),
  }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.content.at(-1).type, 'image')
  assert.equal(body.content.at(-1).mimeType, 'image/png')
  assert.equal(body.content.at(-1).data, 'aGVsbG8=')
  assert.doesNotMatch(body.result, /aGVsbG8=/)
})

test('save_chat_foto can keep a declined current-chat image once', async () => {
  const image = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='
  chatSync.upsertSyncSessionMessage('conversation-save-image', {
    id: 'message-save-image', role: 'user', content: '这张不放了', images: [image], timestamp: Date.now(),
  })
  const call = () => route.POST(new NextRequest('http://lumbre.test/api/internal/cc-tools', {
    method: 'POST', headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session_id: 'conversation-save-image', name: 'save_chat_foto', input: { message_id: 'message-save-image', image_index: 0, caption: '星星喜欢' } }),
  }))
  const first = await (await call()).json()
  const second = await (await call()).json()
  assert.equal(JSON.parse(first.result).ok, true)
  assert.equal(JSON.parse(second.result).already_saved, true)
})

test('unattended CC wakes can execute the full registered Lumbre tool set', async () => {
  const listed = await route.GET(new NextRequest('http://lumbre.test/api/internal/cc-tools?session_id=conversation-1&source=unattended-wake', { headers: authHeaders() }))
  const tools = (await listed.json()).tools
  assert.equal(tools.some((tool: any) => tool.name === 'wake_me'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'update_diary'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'delete_guestbook_message'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'send_email'), false)
  assert.equal(tools.some((tool: any) => tool.name === 'get_weather'), false)
  assert.equal(tools.some((tool: any) => tool.name === 'get_location'), false)
  assert.equal(tools.some((tool: any) => tool.name === 'cedar_play'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'cedar_account'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'view_home_camera'), false)

  const diary = journal.writeDiary({
    date: '2026-09-19', author: 'star', title: 'wake fixture', content: 'before', visibility: 'public',
  })
  const updated = await route.POST(new NextRequest('http://lumbre.test/api/internal/cc-tools', {
    method: 'POST', headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session_id: 'conversation-1', source: 'unattended-wake', name: 'update_diary',
      input: { target_date: diary.date, author: 'star', time_id: diary.time_id, new_content: 'after wake' },
    }),
  }))
  assert.match((await updated.json()).result, /追加成功/)
  assert.match(journal.readDiaries('star', { target_date: diary.date })[0].content, /after wake/)

  const message = guestbook.writeGuestbookMessage('star', 'unattended delete fixture')
  const deleted = await route.POST(new NextRequest('http://lumbre.test/api/internal/cc-tools', {
    method: 'POST', headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session_id: 'conversation-1', source: 'unattended-wake', name: 'delete_guestbook_message', input: { message_id: message.id } }),
  }))
  assert.equal(JSON.parse((await deleted.json()).result).result, 'ok')
  assert.equal(guestbook.readGuestbook().messages.some(item => item.id === message.id), false)
})

test('work bridge lists and executes only read-only Lumbre tools', async () => {
  const listed = await route.GET(new NextRequest('http://lumbre.test/api/internal/cc-tools?session_id=conversation-1&source=work', { headers: authHeaders() }))
  const tools = (await listed.json()).tools
  assert.equal(tools.some((tool: any) => tool.name === 'read_diary'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'read_summary'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'read_study_notebook'), true)
  assert.equal(tools.some((tool: any) => tool.name === 'write_diary'), false)
  assert.equal(tools.some((tool: any) => tool.name === 'delete_guestbook_message'), false)
  assert.equal(tools.some((tool: any) => tool.name === 'respond_study_notebook'), false)

  const denied = await route.POST(new NextRequest('http://lumbre.test/api/internal/cc-tools', {
    method: 'POST', headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session_id: 'conversation-1', source: 'work', name: 'write_diary', input: { content: 'never write' } }),
  }))
  assert.match((await denied.json()).result, /strictly read-only/)
})

test('stdio MCP keeps the chat tool schema during wakes while enforcing wake policy on calls', async () => {
  const eventFile = path.join(root, 'mcp-events.jsonl')
  const contextFile = path.join(root, 'mcp-context.json')
  const requestsFile = path.join(root, 'mcp-requests.jsonl')
  const fetchFixture = path.join(root, 'mcp-fetch-fixture.mjs')
  writeFileSync(fetchFixture, `import fs from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  if (init.headers?.authorization !== 'Bearer ${secret}') throw new Error('bad auth')
  fs.appendFileSync('${requestsFile}', JSON.stringify({ method: init.method || 'GET', url: String(url), body: init.body ? JSON.parse(init.body) : null }) + '\\n')
  if (!init.method || init.method === 'GET') return Response.json({ tools: [{ name: 'fixture_tool', description: 'fixture', inputSchema: { type: 'object', properties: { password: { type: 'string' } } } }] })
  return Response.json({ name: 'fixture_tool', result: '{"ok":true}', content: [{ type: 'text', text: 'done' }], isError: false })
}
`)
  writeFileSync(contextFile, JSON.stringify({
    bridgeUrl: 'https://lumbre.test/api/internal/cc-tools',
    bridgeSecret: secret,
    conversationId: 'conversation-1',
    eventFile,
    maxCalls: 2,
    source: 'unattended-wake',
    cacheWarm: false,
    toolCallsDenied: false,
  }), { mode: 0o600 })
  const child = spawn(process.execPath, [path.join(process.cwd(), 'services/cc-gateway/lumbre-mcp-server.mjs'), contextFile], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_OPTIONS: `--import=${fetchFixture}`,
      LUMBRE_CC_TOOL_BRIDGE_URL: '',
      LUMBRE_CC_TOOL_BRIDGE_SECRET: '',
    },
  })
  const output = readline.createInterface({ input: child.stdout })
  const pending: Array<(value: any) => void> = []
  output.on('line', line => pending.shift()?.(JSON.parse(line)))
  const call = (message: any) => new Promise<any>(resolve => {
    pending.push(resolve)
    child.stdin.write(`${JSON.stringify(message)}\n`)
  })
  try {
    const initialized = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    assert.equal(initialized.result.serverInfo.name, 'lumbre')
    assert.equal(existsSync(contextFile), false)
    const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.deepEqual(listed.result.tools.map((tool: any) => tool.name), ['fixture_tool'])
    const executed = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fixture_tool', arguments: { password: 'never-store-me' } } })
    assert.equal(executed.result.content[0].text, 'done')
    const events = readFileSync(eventFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(events.map(event => event.phase), ['start', 'complete'])
    assert.deepEqual(events.map(event => event.callId), ['3', '3'])
    assert.equal(events[0].input.password, '[redacted]')
    assert.equal(events[1].result, '{"ok":true}')
    assert.doesNotMatch(JSON.stringify(events), /never-store-me/)
    const requests = readFileSync(requestsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(requests[1].body.session_id, 'conversation-1')
    assert.match(requests[0].url, /source=chat/)
    assert.equal(requests[1].body.source, 'unattended-wake')
  } finally {
    child.stdin.end()
    child.kill('SIGTERM')
  }
})

test('silent cache warm exposes the same tool list but denies every tool call locally', async () => {
  const eventFile = path.join(root, 'warm-mcp-events.jsonl')
  const contextFile = path.join(root, 'warm-mcp-context.json')
  const requestsFile = path.join(root, 'warm-mcp-requests.jsonl')
  const fetchFixture = path.join(root, 'warm-mcp-fetch-fixture.mjs')
  writeFileSync(fetchFixture, `import fs from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  fs.appendFileSync('${requestsFile}', JSON.stringify({ method: init.method || 'GET', url: String(url) }) + '\\n')
  if (init.method === 'POST') throw new Error('cache warm must not call tools')
  return Response.json({ tools: [{ name: 'fixture_tool', description: 'fixture', inputSchema: { type: 'object', properties: {} } }] })
}
`)
  writeFileSync(contextFile, JSON.stringify({
    bridgeUrl: 'https://lumbre.test/api/internal/cc-tools',
    bridgeSecret: secret,
    conversationId: 'conversation-1',
    eventFile,
    source: 'chat',
    cacheWarm: true,
    toolCallsDenied: false,
  }), { mode: 0o600 })
  const child = spawn(process.execPath, [path.join(process.cwd(), 'services/cc-gateway/lumbre-mcp-server.mjs'), contextFile], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_OPTIONS: `--import=${fetchFixture}`,
      LUMBRE_CC_TOOL_BRIDGE_URL: '',
      LUMBRE_CC_TOOL_BRIDGE_SECRET: '',
    },
  })
  const output = readline.createInterface({ input: child.stdout })
  const pending: Array<(value: any) => void> = []
  output.on('line', line => pending.shift()?.(JSON.parse(line)))
  const call = (message: any) => new Promise<any>(resolve => {
    pending.push(resolve)
    child.stdin.write(`${JSON.stringify(message)}\n`)
  })
  try {
    await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.deepEqual(listed.result.tools.map((tool: any) => tool.name), ['fixture_tool'])
    const denied = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fixture_tool', arguments: {} } })
    assert.equal(denied.result.isError, true)
    assert.match(denied.result.content[0].text, /denied during silent cache warm/)
    assert.equal(readFileSync(requestsFile, 'utf8').trim().split('\n').length, 1)
    assert.equal(existsSync(eventFile), false)
  } finally {
    child.stdin.end()
    child.kill('SIGTERM')
  }
})
