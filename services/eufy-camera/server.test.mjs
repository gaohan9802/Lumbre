import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'

test('camera bridge keeps health public and every camera action private', async () => {
  const port = 20_000 + (process.pid % 10_000)
  const token = 'camera-bridge-fixture-secret-000000000'
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, EUFY_CAMERA_PORT: String(port), EUFY_CAMERA_TOKEN: token, EUFY_EMAIL: '', EUFY_PASSWORD: '', EUFY_COUNTRY_CODE: 'ES' },
  })
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('bridge did not start')), 5_000)
      child.once('exit', code => reject(new Error(`bridge exited ${code}`)))
      child.stdout.on('data', chunk => {
        if (String(chunk).includes('listening')) { clearTimeout(timer); resolve() }
      })
    })
    const health = await fetch(`http://127.0.0.1:${port}/health`).then(response => response.json())
    assert.deepEqual(health, { ok: true, configured: false, auth: 'signed_out' })
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/snapshot`, { method: 'POST' })).status, 401)
    const invalid = await fetch(`http://127.0.0.1:${port}/v1/snapshot`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ direction: 'around' }),
    })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error, 'invalid_camera_direction')
    const configured = await fetch(`http://127.0.0.1:${port}/v1/snapshot`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    assert.equal(configured.status, 503)
    assert.equal((await configured.json()).error, 'camera_not_configured')
  } finally {
    child.kill('SIGTERM')
  }
})
