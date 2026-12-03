import { readFileSync } from 'node:fs'

const DEFAULT_URL = 'http://eufy-camera:8781'
const MAX_JPEG_BYTES = 12 * 1024 * 1024
const DIRECTIONS = new Set(['left', 'right', 'up', 'down'])

function fileSecret() {
  try { return readFileSync(process.env.LUMBRE_EUFY_CAMERA_TOKEN_FILE || '/persistent/eufy-camera-token', 'utf8').trim() } catch { return '' }
}

function config() {
  const rawUrl = String(process.env.LUMBRE_EUFY_CAMERA_URL || DEFAULT_URL).trim()
  const secret = String(process.env.LUMBRE_EUFY_CAMERA_SECRET || fileSecret())
  if (secret.length < 32) throw new Error('家里的摄像头尚未配置')
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new Error('摄像头桥地址无效') }
  const localHttp = url.protocol === 'http:' && ['eufy-camera', '127.0.0.1', 'localhost'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) throw new Error('摄像头桥地址无效')
  return { url: `${url.toString().replace(/\/$/, '')}/v1/snapshot`, secret }
}

export async function captureHomeCamera(directionValue?: unknown) {
  const { url, secret } = config()
  const direction = directionValue === undefined || directionValue === '' ? undefined : String(directionValue)
  if (direction && !DIRECTIONS.has(direction)) throw new Error('摄像头转向无效')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 50_000)
  timer.unref?.()
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ direction }),
      cache: 'no-store',
      signal: controller.signal,
    })
  } catch (error: any) {
    throw new Error(error?.name === 'AbortError' ? '摄像头取景超时了' : '暂时连不上家里的摄像头')
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    const value = await response.json().catch(() => ({}))
    if (response.status === 428) throw new Error('摄像头登录需要小火重新验证')
    throw new Error(String(value?.error || `摄像头桥返回 ${response.status}`).slice(0, 160))
  }
  const declared = Number(response.headers.get('content-length') || 0)
  if (declared > MAX_JPEG_BYTES) throw new Error('摄像头返回的照片太大了')
  const jpeg = Buffer.from(await response.arrayBuffer())
  if (jpeg.length < 4 || jpeg.length > MAX_JPEG_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('摄像头返回了无效照片')
  return {
    id: `home-camera:${Date.now()}`,
    caption: direction ? `镜头向${({ left: '左', right: '右', up: '上', down: '下' } as const)[direction as 'left' | 'right' | 'up' | 'down']}转后看见的画面` : '刚刚从家里的摄像头看见的画面',
    width: Number(response.headers.get('x-image-width') || 0) || undefined,
    height: Number(response.headers.get('x-image-height') || 0) || undefined,
    url: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
  }
}
