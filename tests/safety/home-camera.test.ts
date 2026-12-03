import assert from 'node:assert/strict'
import test from 'node:test'

const previous = {
  url: process.env.LUMBRE_EUFY_CAMERA_URL,
  secret: process.env.LUMBRE_EUFY_CAMERA_SECRET,
}
process.env.LUMBRE_EUFY_CAMERA_URL = 'http://eufy-camera:8781'
process.env.LUMBRE_EUFY_CAMERA_SECRET = 'camera-bridge-fixture-secret-000000000'

test.after(() => {
  previous.url === undefined ? delete process.env.LUMBRE_EUFY_CAMERA_URL : process.env.LUMBRE_EUFY_CAMERA_URL = previous.url
  previous.secret === undefined ? delete process.env.LUMBRE_EUFY_CAMERA_SECRET : process.env.LUMBRE_EUFY_CAMERA_SECRET = previous.secret
})

test('home camera accepts one bounded JPEG from the private bridge', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'http://eufy-camera:8781/v1/snapshot')
    assert.equal(init?.method, 'POST')
    assert.equal((init?.headers as any).authorization, `Bearer ${process.env.LUMBRE_EUFY_CAMERA_SECRET}`)
    assert.equal(init?.body, '{}')
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), {
      headers: { 'content-type': 'image/jpeg', 'content-length': '4', 'x-image-width': '640', 'x-image-height': '360' },
    })
  }
  try {
    const { captureHomeCamera } = await import('../../src/server/home-camera')
    const shot = await captureHomeCamera()
    assert.equal(shot.width, 640)
    assert.equal(shot.height, 360)
    assert.equal(shot.url, 'data:image/jpeg;base64,/9j/2Q==')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('home camera forwards one bounded movement before capture', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    assert.equal(init?.body, '{"direction":"left"}')
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))
  }
  try {
    const { captureHomeCamera } = await import('../../src/server/home-camera')
    const shot = await captureHomeCamera('left')
    assert.match(shot.caption, /向左转/)
    await assert.rejects(() => captureHomeCamera('around'), /转向无效/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('home camera turns a bridge login challenge into a safe message', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ error: 'auth_required', auth: 'two_factor' }, { status: 428 })
  try {
    const { captureHomeCamera } = await import('../../src/server/home-camera')
    await assert.rejects(() => captureHomeCamera(), /需要小火重新验证/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
