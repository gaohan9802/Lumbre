import { timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, isAbsolute } from 'node:path'
import { EufyMega, FileSessionStore, LoginStatus, PtzDirection } from '@mega-yfue/eufy-sdk'

const PORT = Number(process.env.EUFY_CAMERA_PORT || 8781)
function fileSecret(path) {
  try { return readFileSync(path, 'utf8').trim() } catch { return '' }
}

function decoded(value) {
  try { return Buffer.from(String(value || ''), 'base64').toString('utf8') } catch { return '' }
}

const TOKEN = String(process.env.EUFY_CAMERA_TOKEN || fileSecret(process.env.EUFY_CAMERA_TOKEN_FILE || '/run/secrets/eufy-camera-token'))
const EMAIL = String(process.env.EUFY_EMAIL || decoded(process.env.EUFY_EMAIL_B64)).trim()
const PASSWORD = String(process.env.EUFY_PASSWORD || decoded(process.env.EUFY_PASSWORD_B64))
const COUNTRY = String(process.env.EUFY_COUNTRY_CODE || '').trim().toUpperCase()
const DEVICE_SERIAL = String(process.env.EUFY_DEVICE_SERIAL || '').trim()
const SESSION_FILE = String(process.env.EUFY_SESSION_FILE || '/data/session.json')
const FFMPEG_PATH = String(process.env.EUFY_FFMPEG_PATH || '/usr/bin/ffmpeg')
const MAX_BODY_BYTES = 16 * 1024
const MAX_JPEG_BYTES = 12 * 1024 * 1024
const PTZ_SETTLE_MS = 1_500
const PTZ_DIRECTIONS = new Set(Object.values(PtzDirection))

let client
let loginResult
let loginPromise
let selectedCamera
let cameraOperation = Promise.resolve()
let lastError = ''

function configured() {
  return TOKEN.length >= 32 && EMAIL.includes('@') && PASSWORD.length >= 8 && /^[A-Z]{2}$/.test(COUNTRY) && isAbsolute(SESSION_FILE)
}

function authorized(header = '') {
  if (TOKEN.length < 32 || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice(7))
  const expected = Buffer.from(TOKEN)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function json(response, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

async function body(request) {
  const declared = Number(request.headers['content-length'] || 0)
  if (!Number.isFinite(declared) || declared < 0 || declared > MAX_BODY_BYTES) throw new Error('invalid_body')
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('invalid_body')
    chunks.push(chunk)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_body')
  return value
}

function authStatus(result = loginResult) {
  if (!result) return 'signed_out'
  if (result.status === LoginStatus.Ok) return 'ready'
  if (result.status === LoginStatus.Captcha) return 'captcha'
  if (result.status === LoginStatus.TwoFactor) return 'two_factor'
  return 'unknown'
}

function cameraClient() {
  if (client) return client
  if (!configured()) throw new Error('camera_not_configured')
  mkdirSync(dirname(SESSION_FILE), { recursive: true })
  client = new EufyMega({
    email: EMAIL,
    password: PASSWORD,
    countryCode: COUNTRY,
    store: new FileSessionStore(SESSION_FILE),
    ffmpegPath: FFMPEG_PATH,
    noBroadcast: true,
    pollMs: 0,
    storedSnapshotCache: false,
    prewarmEvents: [],
  })
  client.on('sessionExpired', () => {
    loginResult = undefined
    selectedCamera = undefined
  })
  client.on('error', error => {
    lastError = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
    console.error('[eufy-camera]', lastError)
  })
  return client
}

async function ensureLogin() {
  if (loginResult?.status === LoginStatus.Ok) return loginResult
  if (loginResult?.status === LoginStatus.Captcha || loginResult?.status === LoginStatus.TwoFactor) return loginResult
  if (!loginPromise) {
    loginPromise = cameraClient().login()
      .then(result => (loginResult = result))
      .finally(() => { loginPromise = undefined })
  }
  return loginPromise
}

async function resolveCamera() {
  if (selectedCamera) return selectedCamera
  const eufy = cameraClient()
  const records = DEVICE_SERIAL ? [{ sn: DEVICE_SERIAL }] : await eufy.getDevices()
  const cameras = []
  for (const record of records) {
    if (!record?.sn) continue
    const device = await eufy.getDevice(record.sn)
    const camera = typeof device.camera === 'function' ? device.camera() : undefined
    if (typeof camera?.snapshotLive === 'function') cameras.push({ device, camera })
  }
  if (cameras.length !== 1) throw new Error(cameras.length ? 'multiple_cameras_found' : 'camera_not_found')
  selectedCamera = cameras[0]
  return selectedCamera
}

function direction(value) {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || !PTZ_DIRECTIONS.has(value)) throw new Error('invalid_camera_direction')
  return value
}

async function capture(move) {
  const login = await ensureLogin()
  if (login.status !== LoginStatus.Ok) return { authRequired: authStatus(login) }
  const { device, camera } = await resolveCamera()
  if (move) {
    const ptz = device.ptz?.()
    if (typeof ptz?.rotate !== 'function') throw new Error('camera_ptz_unavailable')
    await ptz.rotate(PtzDirection[move])
    await new Promise(resolve => setTimeout(resolve, PTZ_SETTLE_MS))
  }
  const shot = await camera.snapshotLive()
  const jpeg = Buffer.from(shot?.jpeg || [])
  if (jpeg.length < 4 || jpeg.length > MAX_JPEG_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('invalid_camera_jpeg')
  return { jpeg, width: Number(shot.width) || 0, height: Number(shot.height) || 0, name: device.name || '', model: device.model || '' }
}

function snapshot(move) {
  const next = cameraOperation.catch(() => undefined).then(() => capture(move))
  cameraOperation = next.then(() => undefined, () => undefined)
  return next
}

async function continueLogin(value) {
  const eufy = cameraClient()
  if (loginResult?.status === LoginStatus.TwoFactor) {
    const code = typeof value.code === 'string' ? value.code.trim() : ''
    if (!/^[A-Za-z0-9]{4,12}$/.test(code)) throw new Error('invalid_code')
    loginResult = await eufy.submitVerifyCode(code)
  } else if (loginResult?.status === LoginStatus.Captcha) {
    const answer = typeof value.captcha === 'string' ? value.captcha.trim() : ''
    if (!/^[A-Za-z0-9]{4,12}$/.test(answer)) throw new Error('invalid_captcha')
    loginResult = await eufy.solveCaptcha(answer)
  } else {
    throw new Error('auth_not_pending')
  }
  if (loginResult.status === LoginStatus.Ok) selectedCamera = undefined
  return loginResult
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', 'http://camera.local')
    if (request.method === 'GET' && url.pathname === '/health') {
      return json(response, 200, { ok: true, configured: configured(), auth: authStatus(), last_error: lastError || undefined })
    }
    if (!authorized(String(request.headers.authorization || ''))) return json(response, 401, { error: 'unauthorized' })

    if (request.method === 'GET' && url.pathname === '/v1/auth/status') {
      const result = await ensureLogin()
      return json(response, 200, {
        ok: result.status === LoginStatus.Ok,
        auth: authStatus(result),
        method: result.status === LoginStatus.TwoFactor ? result.method : undefined,
        captcha_image: result.status === LoginStatus.Captcha ? result.image : undefined,
      })
    }
    if (request.method === 'POST' && url.pathname === '/v1/auth') {
      const result = await continueLogin(await body(request))
      return json(response, 200, { ok: result.status === LoginStatus.Ok, auth: authStatus(result) })
    }
    if (request.method === 'POST' && url.pathname === '/v1/snapshot') {
      const input = Number(request.headers['content-length'] || 0) > 0 ? await body(request) : {}
      const result = await snapshot(direction(input.direction))
      if (result.authRequired) return json(response, 428, { error: 'auth_required', auth: result.authRequired })
      response.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': result.jpeg.length,
        'Cache-Control': 'no-store, private',
        'X-Image-Width': String(result.width),
        'X-Image-Height': String(result.height),
        'X-Camera-Name': encodeURIComponent(result.name),
        'X-Camera-Model': encodeURIComponent(result.model),
      })
      return response.end(result.jpeg)
    }
    return json(response, 404, { error: 'not_found' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lastError = message.slice(0, 300)
    const status = ['invalid_body', 'invalid_code', 'invalid_captcha', 'invalid_camera_direction'].includes(message) ? 400
      : message === 'auth_not_pending' ? 409
        : message === 'camera_ptz_unavailable' ? 409
        : message === 'camera_not_configured' ? 503
          : 500
    return json(response, status, { error: message.slice(0, 120) })
  }
})

server.listen(PORT, '0.0.0.0', () => console.log(`[eufy-camera] listening on ${PORT}`))

async function close() {
  server.close()
  try { await client?.disconnect() } catch {}
}
process.on('SIGTERM', () => void close())
process.on('SIGINT', () => void close())
