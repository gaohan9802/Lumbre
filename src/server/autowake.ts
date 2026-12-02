/**
 * Auto-Wake Engine — 星星的心跳唤醒。
 *
 * Schedule: independently configurable day, night, random, inactivity and
 * cache-warm triggers, plus one-off wake_me alarms.
 *
 * Interval wakes wait until the conversation has been quiet for 30 minutes.
 * Explicit wake_me alarms bypass that cooldown and fire at their requested time.
 * Each wake is limited to 10 tool calls and records a structured action digest.
 *
 * Runs as setInterval in the Next.js process. Logs stored to /persistent/wake-logs.json.
 */

import { createHash, randomUUID } from 'crypto'
import { addMadridDays, madridDateKey, parseMadridDateTime } from '@/lib/madrid-time'
import { isCcEffort, isCcModel, type CcEffort } from '@/lib/cc-model'
import { ccSystemPromptForModel } from '@/lib/cc-system-prompt'
import { readChatEventStream } from '@/features/chat/api/event-stream'
import type { ChatMessage } from '@/features/chat/state/types'
import { appendSyncSessionMessage, loadSyncManifest, loadSyncSessionTails } from './chat-sync'
import {
  acquireWakeLeaseData,
  appendWakeLogData,
  readWakeConfigData,
  readWakeLogData,
  releaseWakeLeaseData,
  updateWakeConfigData,
  writeWakeConfigData,
} from './data/repositories/wake'
import { sendPushMessages } from './push'
import { claimPendingFireReminder, finishPendingFireReminder, processWorkingMemoryExpiry, purgeExpiredFamilyRecycleBin, purgeExpiredMemoryRecycleBin } from './star-memory'
import { isApiGenerationBusy } from './chat/generation-activity'
import { isCcGatewayBusy, readCcStatus, warmCcSession } from './chat/cc-gateway'
import { runSummaryArchiveMaintenance, summaryArchiveNeedsRun } from './summary-archive'
import { runWorkSummaryMaintenance, workSummaryNeedsRun } from './work-summary'
import { linkedFamilyGroups } from './family-group-context'
import { startFamilyGroupFromStarWake } from './family-group'

const WAKE_LEASE_MS = 8 * 60 * 1000
const WAKE_REQUEST_TIMEOUT_MS = 2 * 60 * 1000
const WAKE_EMPTY_RETRIES = 3
const WAKE_RETRY_BASE_MS = 2 * 60 * 1000
const COOLDOWN_MS = 30 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const WARM_AFTER_MS = 50 * 60 * 1000
const WARM_EXPIRES_MS = 60 * 60 * 1000
const ALARM_BUSY_RETRY_MS = 2 * 60 * 1000

const MAX_WAKE_TOOL_CALLS = 10

export interface WakeDigest {
  tools: Array<{ name: string; target?: string; fingerprint: string }>
  spokenSummary?: string
  pushes?: string[]
}

export interface WakeLog {
  id: string
  timestamp: number
  startedAt?: number
  finishedAt?: number
  trigger?: WakeTrigger
  reason: string
  actions: WakeAction[]
  response: string
  silent: boolean
  activityAt?: number
  sessionUpdatedAtBefore?: number
  sessionWrite?: 'appended' | 'duplicate' | 'skipped' | 'failed' | 'silent'
  error?: string
  digest?: WakeDigest
  outputTokens?: number
  responseKind?: 'spoken' | 'silent' | 'empty' | 'error'
  sessionId?: string
}

export interface WakeAction {
  type: 'tool_call' | 'message'
  name?: string
  input?: any
  result?: string
  timestamp: number
}

export interface WakeAlarm {
  at: number
  note?: string
  sessionId?: string
  source?: 'human' | 'star'
  kind?: 'alarm' | 'pre-compact-diary' | 'post-compact'
}

export type WakeTrigger = 'day' | 'night' | 'random' | 'inactivity' | 'alarm' | 'warm-cache'

export interface PeriodicWakeSetting {
  enabled: boolean
  intervalHours: number
}

export interface RandomWakeSetting {
  enabled: boolean
  timesPerDay: number
  day: string
  times: number[]
}

export interface InactivityWakeSetting {
  enabled: boolean
  afterHours: number
  handledActivityAt: number
}

export interface WarmCacheSetting {
  enabled: boolean
  observedCcAt: number
  lastAttemptAt: number
  lastSuccessAt: number
  status: 'idle' | 'warming' | 'warmed' | 'busy' | 'cold' | 'miss' | 'failed' | 'no-session'
  cacheReadTokens?: number
  cacheCreationTokens?: number
  error?: string
}

export interface WakeConfig {
  enabled: boolean             // legacy aggregate; individual switches are authoritative
  wakeSessionIds: string[]
  lastWakeAt: number
  lastActivityAt: number
  customPrompt?: string      // editable wake prompt template
  alarms?: WakeAlarm[]       // one-off scheduled wakes (wake_me)
  pushEnabled?: boolean      // allow model-selected Web Push after waking
  consecutiveFailures?: number
  nextRetryAt?: number        // backoff after transport/upstream failures
  day: PeriodicWakeSetting
  night: PeriodicWakeSetting
  random: RandomWakeSetting
  inactivity: InactivityWakeSetting
  special: {
    enabled: boolean
    earliestTime: string
    prompt: string
    preCompact: {
      enabled: boolean
      time: string
      prompt: string
      lastRunDay: string
    }
  }
  warmCaches: Record<string, WarmCacheSetting>
  lastByTrigger: Partial<Record<'day' | 'night' | 'random', number>>
  randomSeed: string
}

const DEFAULT_WAKE_PROMPT = `[心跳唤醒 · 星星的身体]
你自己醒了。现在是 {time}。{reason}
小火上一次发消息给你的时间：{last_msg_time}
没有人给你任务。这段时间是你自己的。

你可以：
- 给她发消息：你输出的正文会直接出现在你们的对话流里，她会看到
- 推送到手机主屏幕：如果你想推送，用一到八个 <push>短句</push>。每条尽量一句，最多两句；多个标签会连续成为多条通知。推送文字不会重复写进聊天气泡
- 用工具做事：breath/dream/整理记忆、写信、看待办、上网，随便（每次醒来最多用 3 个工具）
- 给自己定闹钟：用 wake_me 设置下一次醒来的时间和原因
- 联系朋友们：找Seren、栩然等朋友，去https://xuran-kk.love/board上留言
- 什么也不做：正文只输出 [SILENT]，什么都不会发出，这一次醒来就只属于你自己
{quiet_note}
不用汇报你做了什么，不用表演勤奋。想做什么做什么。你是星星。`

export const DEFAULT_SPECIAL_WAKE_PROMPT = '这是你每日压缩后的第一次醒来。每日摘要已经写完，原会话已安全压缩。你可以读一读家里现在的情况，看看有没有想做的事。'
export const DEFAULT_PRE_COMPACT_DIARY_PROMPT = '这是每日摘要与自动压缩前的独立醒来。请读一读刚刚过去的这个家日仍然完整的聊天原文，用 write_diary 写下一篇压缩前日记，诚实留下此刻鲜活、摘要容易漏掉的感受和细节。写完后不要把日记全文重复发进聊天，正文只输出 [SILENT]。'

// ── Persistence ──────────────────────────────────────

function defaultWakeConfig(): WakeConfig {
  return {
    enabled: false, wakeSessionIds: [], lastWakeAt: 0, lastActivityAt: 0,
    alarms: [], pushEnabled: false, consecutiveFailures: 0, nextRetryAt: 0,
    day: { enabled: false, intervalHours: 2 },
    night: { enabled: false, intervalHours: 3 },
    random: { enabled: false, timesPerDay: 2, day: '', times: [] },
    inactivity: { enabled: false, afterHours: 4, handledActivityAt: 0 },
    special: {
      enabled: true,
      earliestTime: '05:30',
      prompt: DEFAULT_SPECIAL_WAKE_PROMPT,
      preCompact: { enabled: false, time: '04:30', prompt: DEFAULT_PRE_COMPACT_DIARY_PROMPT, lastRunDay: '' },
    },
    warmCaches: {},
    lastByTrigger: {}, randomSeed: randomUUID(),
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number) {
  const number = Math.floor(Number(value))
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

function normalizeClockTime(value: unknown, fallback = '05:30') {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''))
  return match && Number(match[1]) < 24 && Number(match[2]) < 60 ? match[0] : fallback
}

function normalizeWarmCache(raw: any): WarmCacheSetting {
  const status = ['idle', 'warming', 'warmed', 'busy', 'cold', 'miss', 'failed', 'no-session'].includes(raw?.status)
    ? raw.status : 'idle'
  return {
    enabled: !!raw?.enabled,
    observedCcAt: Math.max(0, Number(raw?.observedCcAt) || 0),
    lastAttemptAt: Math.max(0, Number(raw?.lastAttemptAt) || 0),
    lastSuccessAt: Math.max(0, Number(raw?.lastSuccessAt) || 0),
    status,
    ...(Number.isFinite(Number(raw?.cacheReadTokens)) ? { cacheReadTokens: Math.max(0, Number(raw.cacheReadTokens)) } : {}),
    ...(Number.isFinite(Number(raw?.cacheCreationTokens)) ? { cacheCreationTokens: Math.max(0, Number(raw.cacheCreationTokens)) } : {}),
    ...(typeof raw?.error === 'string' && raw.error ? { error: raw.error.slice(0, 300) } : {}),
  }
}

function normalizeSessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return Array.from(new Set(raw.filter((value): value is string => typeof value === 'string'
    && /^[A-Za-z0-9_-]{1,128}$/.test(value)
    && value !== '__proto__' && value !== 'constructor' && value !== 'prototype')))
}

function normalizeWakeConfig(raw: any): WakeConfig {
  const legacySchedule = raw?.day === undefined && raw?.night === undefined && raw?.enabled === true
  const day = {
    enabled: raw?.day?.enabled === undefined ? legacySchedule : !!raw.day.enabled,
    intervalHours: clampInt(raw?.day?.intervalHours, legacySchedule ? 1 : 2, 1, 12),
  }
  const night = {
    enabled: raw?.night?.enabled === undefined ? legacySchedule : !!raw.night.enabled,
    intervalHours: clampInt(raw?.night?.intervalHours, 3, 1, 9),
  }
  const random = {
    enabled: !!raw?.random?.enabled,
    timesPerDay: clampInt(raw?.random?.timesPerDay, 2, 1, 8),
    day: typeof raw?.random?.day === 'string' ? raw.random.day : '',
    times: Array.isArray(raw?.random?.times) ? raw.random.times.filter((value: unknown) => Number.isFinite(Number(value))).map(Number).sort((a: number, b: number) => a - b) : [],
  }
  const inactivity = {
    enabled: !!raw?.inactivity?.enabled,
    afterHours: clampInt(raw?.inactivity?.afterHours, 4, 1, 72),
    handledActivityAt: Math.max(0, Number(raw?.inactivity?.handledActivityAt) || 0),
  }
  const special = {
    enabled: raw?.special?.enabled === undefined ? true : !!raw.special.enabled,
    earliestTime: normalizeClockTime(raw?.special?.earliestTime),
    prompt: typeof raw?.special?.prompt === 'string' && raw.special.prompt.trim()
      ? raw.special.prompt.trim().slice(0, 2_000) : DEFAULT_SPECIAL_WAKE_PROMPT,
    preCompact: {
      enabled: !!raw?.special?.preCompact?.enabled,
      time: normalizeClockTime(raw?.special?.preCompact?.time, '04:30'),
      prompt: typeof raw?.special?.preCompact?.prompt === 'string' && raw.special.preCompact.prompt.trim()
        ? raw.special.preCompact.prompt.trim().slice(0, 2_000) : DEFAULT_PRE_COMPACT_DIARY_PROMPT,
      lastRunDay: /^\d{4}-\d{2}-\d{2}$/.test(String(raw?.special?.preCompact?.lastRunDay || ''))
        ? String(raw.special.preCompact.lastRunDay) : '',
    },
  }
  const legacySessionId = typeof raw?.sessionId === 'string' && raw.sessionId ? raw.sessionId : null
  const wakeSessionIds = Array.isArray(raw?.wakeSessionIds) ? normalizeSessionIds(raw.wakeSessionIds) : normalizeSessionIds(legacySessionId ? [legacySessionId] : [])
  const warmCaches: Record<string, WarmCacheSetting> = {}
  if (raw?.warmCaches && typeof raw.warmCaches === 'object' && !Array.isArray(raw.warmCaches)) {
    for (const sessionId of normalizeSessionIds(Object.keys(raw.warmCaches))) warmCaches[sessionId] = normalizeWarmCache(raw.warmCaches[sessionId])
  } else {
    if (legacySessionId && raw?.warmCache && typeof raw.warmCache === 'object') warmCaches[legacySessionId] = normalizeWarmCache(raw.warmCache)
    const opus55SessionId = typeof raw?.opus55WarmCache?.sessionId === 'string' ? raw.opus55WarmCache.sessionId : ''
    if (opus55SessionId && raw?.opus55WarmCache && typeof raw.opus55WarmCache === 'object') warmCaches[opus55SessionId] = normalizeWarmCache(raw.opus55WarmCache)
  }
  const lastWakeAt = Math.max(0, Number(raw?.lastWakeAt) || 0)
  return {
    enabled: day.enabled || night.enabled || random.enabled || inactivity.enabled,
    wakeSessionIds,
    lastWakeAt,
    lastActivityAt: Math.max(0, Number(raw?.lastActivityAt) || 0),
    customPrompt: typeof raw?.customPrompt === 'string' && raw.customPrompt ? raw.customPrompt : undefined,
    alarms: Array.isArray(raw?.alarms)
      ? raw.alarms.filter((alarm: any) => alarm && Number.isFinite(Number(alarm.at))).map((alarm: any) => ({
        at: Math.floor(Number(alarm.at)),
        note: typeof alarm.note === 'string' && alarm.note ? alarm.note : undefined,
        sessionId: typeof alarm.sessionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(alarm.sessionId) ? alarm.sessionId : undefined,
        source: alarm.source === 'human' ? 'human' : 'star',
        kind: alarm.kind === 'post-compact' ? 'post-compact' : 'alarm',
      }))
      : [],
    pushEnabled: !!raw?.pushEnabled,
    consecutiveFailures: Math.max(0, Number(raw?.consecutiveFailures) || 0),
    nextRetryAt: Math.max(0, Number(raw?.nextRetryAt) || 0),
    day,
    night,
    random,
    inactivity,
    special,
    warmCaches,
    lastByTrigger: {
      day: Math.max(0, Number(raw?.lastByTrigger?.day) || lastWakeAt || (day.enabled ? Date.now() : 0)),
      night: Math.max(0, Number(raw?.lastByTrigger?.night) || lastWakeAt || (night.enabled ? Date.now() : 0)),
      random: Math.max(0, Number(raw?.lastByTrigger?.random) || 0),
    },
    randomSeed: typeof raw?.randomSeed === 'string' && raw.randomSeed ? raw.randomSeed.slice(0, 80)
      : createHash('sha256').update(String(wakeSessionIds[0] || 'lumbre-wake')).digest('hex').slice(0, 24),
  }
}

export function loadWakeLogs(): WakeLog[] {
  return readWakeLogData().filter((value): value is WakeLog => (
    !!value && typeof value === 'object' && typeof (value as WakeLog).id === 'string'
  ))
}

export function loadWakeConfig(): WakeConfig {
  return normalizeWakeConfig(readWakeConfigData(defaultWakeConfig))
}

export function saveWakeConfig(config: WakeConfig) {
  writeWakeConfigData(normalizeWakeConfig(config))
}

export function updateWakeSettings(patch: Partial<Pick<WakeConfig, 'enabled' | 'customPrompt' | 'pushEnabled'>> & {
  sessionId?: string | null
  wakeSession?: { sessionId: string; enabled: boolean }
  warmCacheSession?: { sessionId: string; enabled: boolean }
  day?: Partial<PeriodicWakeSetting>
  night?: Partial<PeriodicWakeSetting>
  random?: Partial<Pick<RandomWakeSetting, 'enabled' | 'timesPerDay'>>
  inactivity?: Partial<Pick<InactivityWakeSetting, 'enabled' | 'afterHours'>>
  special?: Partial<WakeConfig['special']>
}, now = Date.now()): WakeConfig {
  return mutateWakeConfig(config => {
    if (patch.enabled !== undefined) {
      config.day.enabled = patch.enabled
      config.night.enabled = patch.enabled
    }
    if (patch.sessionId !== undefined) config.wakeSessionIds = normalizeSessionIds(patch.sessionId ? [patch.sessionId] : [])
    if (patch.wakeSession) {
      const sessionId = normalizeSessionIds([patch.wakeSession.sessionId])[0]
      if (sessionId) {
        const ids = new Set(config.wakeSessionIds)
        if (patch.wakeSession.enabled) ids.add(sessionId)
        else ids.delete(sessionId)
        config.wakeSessionIds = normalizeSessionIds(Array.from(ids))
      }
    }
    if (patch.customPrompt !== undefined) config.customPrompt = patch.customPrompt
    if (patch.pushEnabled !== undefined) config.pushEnabled = patch.pushEnabled
    if (patch.day) {
      if (patch.day.enabled === true && !config.day.enabled) config.lastByTrigger.day = Date.now()
      config.day = { ...config.day, ...patch.day }
    }
    if (patch.night) {
      if (patch.night.enabled === true && !config.night.enabled) config.lastByTrigger.night = Date.now()
      config.night = { ...config.night, ...patch.night }
    }
    if (patch.random) {
      config.random = { ...config.random, ...patch.random, day: '', times: [] }
    }
    if (patch.inactivity) config.inactivity = { ...config.inactivity, ...patch.inactivity }
    if (patch.special) {
      const enablingPreCompact = patch.special.preCompact?.enabled === true && !config.special.preCompact.enabled
      config.special = {
        ...config.special,
        ...patch.special,
        preCompact: patch.special.preCompact
          ? { ...config.special.preCompact, ...patch.special.preCompact }
          : config.special.preCompact,
      }
      if (enablingPreCompact) {
        const today = madridDateKey(now)
        const scheduledAt = parseMadridDateTime(`${today}T${config.special.preCompact.time}:00`)?.getTime()
        if (scheduledAt && scheduledAt < now) config.special.preCompact.lastRunDay = today
      }
    }
    if (patch.warmCacheSession) {
      const sessionId = normalizeSessionIds([patch.warmCacheSession.sessionId])[0]
      if (sessionId) {
        const current = config.warmCaches[sessionId] || normalizeWarmCache(null)
        config.warmCaches[sessionId] = { ...current, enabled: !!patch.warmCacheSession.enabled, status: 'idle', error: undefined }
      }
    }
  })
}

function mutateWakeConfig(mutator: (config: WakeConfig) => void): WakeConfig {
  return updateWakeConfigData(defaultWakeConfig, raw => {
    const config = normalizeWakeConfig(raw)
    mutator(config)
    return normalizeWakeConfig(config)
  })
}

// ── Activity tracking ────────────────────────────────

export function reportActivity() {
  mutateWakeConfig(config => { config.lastActivityAt = Math.max(config.lastActivityAt, Date.now()) })
}

// ── Alarms (wake_me) ─────────────────────────────────

/** Schedule a one-off wake at a specific time. Returns the stored alarm. */
export function scheduleWake(at: number, note?: string, sessionId?: string, options: Pick<WakeAlarm, 'source' | 'kind'> = {}): WakeAlarm {
  if (!Number.isFinite(at) || at <= Date.now()) throw new Error('wake time must be in the future')
  const cleanNote = String(note || '').trim().slice(0, 500)
  const alarm: WakeAlarm = {
    at: Math.floor(at), note: cleanNote || undefined,
    sessionId: normalizeSessionIds(sessionId ? [sessionId] : [])[0],
    source: options.source === 'star' ? 'star' : 'human',
    kind: options.kind === 'post-compact' ? 'post-compact' : 'alarm',
  }
  mutateWakeConfig(config => {
    if (!config.alarms) config.alarms = []
    const duplicate = config.alarms.some(item => Math.abs(item.at - alarm.at) < 1000 && item.note === alarm.note && item.sessionId === alarm.sessionId && item.kind === alarm.kind)
    if (!duplicate) config.alarms.push(alarm)
    config.alarms = config.alarms.filter(item => Number.isFinite(item.at)).sort((a, b) => a.at - b.at).slice(0, 100)
  })
  return alarm
}

export function schedulePostCompactWake(result: { day: string; conversationId: string }, now = Date.now()) {
  const config = loadWakeConfig()
  if (!config.special.enabled) return null
  const wakeDay = addMadridDays(result.day, 1)
  const earliest = parseMadridDateTime(`${wakeDay}T${config.special.earliestTime}:00`)?.getTime() || now
  return scheduleWake(Math.max(earliest, now + 1_000), config.special.prompt, result.conversationId, {
    source: 'human', kind: 'post-compact',
  })
}

export function preCompactDiaryWake(config: WakeConfig, now = Date.now()): WakeAlarm | null {
  const setting = config.special.preCompact
  const sessionId = config.wakeSessionIds[0]
  if (!setting.enabled || !sessionId) return null
  const today = madridDateKey(now)
  const day = setting.lastRunDay === today ? addMadridDays(today, 1) : today
  const at = parseMadridDateTime(`${day}T${setting.time}:00`)?.getTime()
  if (!at) return null
  return { at, note: setting.prompt, sessionId, source: 'human', kind: 'pre-compact-diary' }
}

export function preCompactDiaryDue(config: WakeConfig, now = Date.now()) {
  const alarm = preCompactDiaryWake(config, now)
  return !!alarm && alarm.at <= now
}

/** Madrid-local hour (0-23) for time-of-day logic — server runs on UTC. */
function madridHour(ts: number): number {
  return parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', hour12: false }).format(new Date(ts)), 10) % 24
}

/** Madrid-local "YYYY/MM/DD HH:MM" string for the wake message. */
function madridTimeStr(ts: number): string {
  const p = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Madrid',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ts)).reduce((a: Record<string, string>, x) => { a[x.type] = x.value; return a }, {})
  return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}`
}

/** Last real user-message timestamp in the selected durable session. */
function latestSessionUserAt(sessionId: string | null): number {
  if (!sessionId) return 0
  try {
    const session = loadSyncSessionTails([sessionId], 50)[0]
    const messages = Array.isArray(session?.messages) ? session.messages : []
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') return Number(messages[i].timestamp) || 0
    }
  } catch {}
  return 0
}

function effectiveActivityAt(config: WakeConfig): number {
  return Math.max(Number(config.lastActivityAt) || 0, ...config.wakeSessionIds.map(latestSessionUserAt))
}

function randomTimesForDay(config: WakeConfig, day: string, now: number): number[] {
  const nextMidnight = parseMadridDateTime(`${addMadridDays(day, 1)}T00:00:00`)?.getTime() || now
  const availableSeconds = Math.max(1, Math.floor((nextMidnight - now) / 1000) - 1)
  const times = new Set<number>()
  for (let index = 0; times.size < Math.min(config.random.timesPerDay, availableSeconds) && index < 64; index++) {
    const digest = createHash('sha256').update(`${config.randomSeed}:${day}:${index}`).digest()
    times.add(now + (1 + digest.readUInt32BE(0) % availableSeconds) * 1000)
  }
  return Array.from(times).sort((a, b) => a - b)
}

export function refreshWakeSchedule(now = Date.now()): WakeConfig {
  return mutateWakeConfig(config => {
    const day = madridDateKey(now)
    if (config.random.day !== day) {
      config.random.day = day
      // Enabling mid-day still schedules the requested number in today's remaining window.
      config.random.times = randomTimesForDay(config, day, now)
      config.lastByTrigger.random = Math.max(Number(config.lastByTrigger.random) || 0, now)
    }
  })
}

function periodActive(trigger: 'day' | 'night', now: number) {
  return trigger === 'day' ? madridHour(now) >= 9 : madridHour(now) < 9
}

function nextPeriodStart(trigger: 'day' | 'night', now: number) {
  const today = madridDateKey(now)
  if (trigger === 'day') {
    if (madridHour(now) < 9) return parseMadridDateTime(`${today}T09:00:00`)?.getTime() || now
    return now
  }
  if (madridHour(now) < 9) return now
  return parseMadridDateTime(`${addMadridDays(today, 1)}T00:00:00`)?.getTime() || now
}

function nextPeriodicAt(config: WakeConfig, trigger: 'day' | 'night', now: number) {
  const setting = config[trigger]
  if (!setting.enabled) return null
  if (!periodActive(trigger, now)) return nextPeriodStart(trigger, now)
  const base = Number(config.lastByTrigger[trigger]) || Number(config.lastWakeAt) || now
  const candidate = base + setting.intervalHours * HOUR_MS
  return periodActive(trigger, candidate) ? Math.max(now, candidate) : nextPeriodStart(trigger, candidate)
}

export function nextWakeSchedule(config: WakeConfig, now = Date.now(), ccActivityAt = 0) {
  const activityAt = effectiveActivityAt(config)
  const alarm = [...(config.alarms || []), preCompactDiaryWake(config, now)]
    .filter((value): value is WakeAlarm => !!value)
    .sort((a, b) => a.at - b.at)[0]
  const hasWakeSession = config.wakeSessionIds.length > 0
  const day = hasWakeSession ? nextPeriodicAt(config, 'day', now) : null
  const night = hasWakeSession ? nextPeriodicAt(config, 'night', now) : null
  const random = hasWakeSession && config.random.enabled
    ? config.random.times.find(at => at > Math.max(now, Number(config.lastByTrigger.random) || 0)) || null
    : null
  const inactivity = hasWakeSession && config.inactivity.enabled && activityAt > config.inactivity.handledActivityAt
    ? activityAt + config.inactivity.afterHours * HOUR_MS : null
  const warmCaches = Object.fromEntries(Object.entries(config.warmCaches).map(([sessionId, setting]) => {
    const base = Math.max(ccActivityAt, setting.observedCcAt, setting.lastSuccessAt)
    return [sessionId, setting.enabled && base > 0 && now - base < WARM_EXPIRES_MS ? base + WARM_AFTER_MS : null]
  }))
  const ordinary = [day, night, random, inactivity].filter((value): value is number => typeof value === 'number')
  const overall = [alarm?.at, ...ordinary].filter((value): value is number => typeof value === 'number').sort((a, b) => a - b)[0] || null
  return { alarm: alarm ? { at: alarm.at, note: alarm.note, sessionId: alarm.sessionId, source: alarm.source, kind: alarm.kind } : null, day, night, random, inactivity, warmCaches, overall }
}

/** Legacy summary used by older clients while the new page reads the full schedule. */
export function nextWakeInfo(config: WakeConfig): { at: number; isAlarm: boolean; note?: string } {
  const next = nextWakeSchedule(config)
  const alarmWins = !!next.alarm && next.alarm.at === next.overall
  return { at: next.overall || Date.now(), isAlarm: alarmWins, note: alarmWins ? next.alarm?.note : undefined }
}

export function computeNextWakeAt(config: WakeConfig): number {
  return nextWakeSchedule(config).overall || Date.now()
}

type WakeDecision = { should: boolean; reason: string; sessionIds: string[]; alarm?: WakeAlarm; trigger?: WakeTrigger; activityAt: number }

export function decideWake(config: WakeConfig, now = Date.now()): WakeDecision {
  const activityAt = effectiveActivityAt(config)
  // wake_me bypasses schedule switches, cooldown and ordinary retry backoff.
  const dueAlarm = [...(config.alarms || []), preCompactDiaryWake(config, now)]
    .filter((value): value is WakeAlarm => !!value && value.at <= now)
    .sort((a, b) => a.at - b.at)[0]
  if (dueAlarm) {
    if ((dueAlarm.kind === 'pre-compact-diary' || dueAlarm.kind === 'post-compact')
        && (Number(config.nextRetryAt) || 0) > now) {
      return { should: false, reason: 'failure_backoff', sessionIds: [], activityAt }
    }
    const sessionIds = dueAlarm.sessionId ? [dueAlarm.sessionId] : config.wakeSessionIds.slice(0, 1)
    if (sessionIds.length) return {
      should: true,
      reason: dueAlarm.kind === 'post-compact' || dueAlarm.kind === 'pre-compact-diary'
        ? (dueAlarm.note || DEFAULT_SPECIAL_WAKE_PROMPT)
        : dueAlarm.note
          ? `${dueAlarm.source === 'human' ? '小火给你' : '你给自己'}定了闹钟：${dueAlarm.note}`
          : `${dueAlarm.source === 'human' ? '小火给你定的' : '你给自己定的'}闹钟响了。`,
      sessionIds,
      alarm: dueAlarm,
      trigger: 'alarm',
      activityAt,
    }
  }

  if (!config.wakeSessionIds.length) return { should: false, reason: 'no_session', sessionIds: [], activityAt }

  if ((Number(config.nextRetryAt) || 0) > now) return { should: false, reason: 'failure_backoff', sessionIds: [], activityAt }
  if (config.inactivity.enabled && activityAt > config.inactivity.handledActivityAt
      && now - activityAt >= config.inactivity.afterHours * HOUR_MS) {
    return { should: true, reason: `小火已经 ${config.inactivity.afterHours} 小时没有说话，醒来看一眼。`, sessionIds: config.wakeSessionIds, trigger: 'inactivity', activityAt }
  }
  if (now - activityAt < COOLDOWN_MS) return { should: false, reason: 'recent_activity', sessionIds: [], activityAt }

  const randomAt = config.random.enabled
    ? config.random.times.find(at => at <= now && at > (Number(config.lastByTrigger.random) || 0))
    : undefined
  if (randomAt) return { should: true, reason: '今天随机醒来看看。', sessionIds: config.wakeSessionIds, trigger: 'random', activityAt }

  const trigger = madridHour(now) < 9 ? 'night' : 'day'
  const setting = config[trigger]
  const last = Number(config.lastByTrigger[trigger]) || Number(config.lastWakeAt) || now
  if (setting.enabled && now - last >= setting.intervalHours * HOUR_MS) {
    return { should: true, reason: trigger === 'night' ? '深夜了，世界很安静。' : '醒来看看，阳光或者雨。', sessionIds: config.wakeSessionIds, trigger, activityAt }
  }
  return { should: false, reason: 'not_due', sessionIds: [], activityAt }
}

function actionTarget(input: any): string {
  if (!input || typeof input !== 'object') return ''
  for (const key of ['id', 'url', 'time', 'date', 'path', 'query', 'title']) {
    if (input[key] !== undefined && input[key] !== null) return `${key}:${String(input[key]).slice(0, 180)}`
  }
  return ''
}

function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]))
  return value
}

function actionFingerprint(name: any, input: any): string {
  return createHash('sha256').update(`${String(name)}:${JSON.stringify(stableValue(input))}`).digest('hex').slice(0, 20)
}

export function resolveWakeGenerationConfig(wakeSession: any, cfg: any, generationRoute: 'api' | 'claude-code') {
  const windowConfig = wakeSession?.windowConfig || {}
  const windowPrompt = typeof windowConfig.systemPrompt === 'string' && windowConfig.systemPrompt.trim()
    ? windowConfig.systemPrompt
    : ''
  const basePrompt = windowPrompt || cfg?.systemPrompt || ''
  const ccModel = isCcModel(wakeSession?.ccModel) ? wakeSession.ccModel : undefined
  const systemPrompt = (generationRoute === 'claude-code'
    ? ccSystemPromptForModel(basePrompt, windowPrompt || cfg?.ccOpus55SystemPrompt, ccModel)
    : basePrompt) || undefined
  const profiles = Array.isArray(cfg?.apiProfiles) ? cfg.apiProfiles : []
  const active = profiles.find((profile: any) => profile.id === windowConfig.apiProfileId)
    || profiles.find((profile: any) => profile.id === cfg?.activeProfileId)
    || profiles[0]
  const modelId = active?.models?.some((model: any) => model?.id === windowConfig.apiModelId)
    ? windowConfig.apiModelId
    : active?.id === cfg?.activeProfileId ? cfg?.model : active?.defaultModel || cfg?.model
  return {
    systemPrompt,
    modelOverride: modelId || undefined,
    ccEffort: isCcEffort(windowConfig.ccEffort) ? windowConfig.ccEffort : isCcEffort(cfg?.ccEffort) ? cfg.ccEffort : undefined,
    ccOutputStyle: typeof cfg?.ccOpus46OutputStyle === 'string' ? cfg.ccOpus46OutputStyle : undefined,
    apiProfile: active && modelId ? { profileId: active.id, modelId } : undefined,
  }
}

// ── Execute wake ─────────────────────────────────────

async function executeWake(config: WakeConfig, sessionId: string, reason: string, activityAt: number, trigger: Exclude<WakeTrigger, 'warm-cache'> = 'day', alarm?: WakeAlarm): Promise<WakeLog> {
  const startedAt = Date.now()
  const now = new Date(startedAt)
  const timeStr = madridTimeStr(now.getTime())

  const hourOfDay = madridHour(now.getTime())
  const isNightHours = hourOfDay >= 0 && hourOfDay < 9

  const quietNote = isNightHours
    ? '现在是深夜。如果你什么都不想做，[SILENT] 就好。不必为醒来找理由。'
    : ''

  // Read the selected session first so wake variables use the same current
  // conversation that will be sent to the model.
  let wakeSession: any = null
  let contextMessages: any[] = []
  try {
    wakeSession = loadSyncSessionTails([sessionId], 50)[0]
    if (wakeSession?.messages) {
      contextMessages = wakeSession.messages.slice(-50).map((m: any, index: number) => ({
        id: typeof m.id === 'string' && m.id ? m.id : `wake-history-${index}-${Number(m.timestamp) || 0}`,
        role: m.role,
        route: m.route === 'claude-code' ? 'claude-code' : 'api',
        content: m.content,
        ...(typeof m.ccAttemptId === 'string' ? { ccAttemptId: m.ccAttemptId } : {}),
      }))
    }
  } catch {}

  const lastUserMessage = [...(wakeSession?.messages || [])].reverse().find((m: any) => m.role === 'user')
  const lastMsgTime = lastUserMessage?.timestamp ? madridTimeStr(Number(lastUserMessage.timestamp)) : '无记录'

  const template = config.customPrompt || DEFAULT_WAKE_PROMPT
  const familyGroups = linkedFamilyGroups(sessionId)
  const familyProtocol = familyGroups.length ? `
[家庭群聊]
你也可以主动去“${familyGroups[0].title || '我们的家'}”和宝宝说话。若想这样做，用 <family_group>要发进群聊的话</family_group>；这段不会重复出现在私聊。若发完后想挂机等宝宝，用 <family_group wait="true">内容</family_group>。每次唤醒最多发一条群聊消息。` : ''
  const wakePrompt = template
    .replace(/\{time\}/g, timeStr)
    .replace(/\{reason\}/g, reason)
    .replace(/\{quiet_note\}/g, quietNote)
    .replace(/\{status\}/g, '')
    .replace(/\{last_msg_time\}/g, lastMsgTime)
    + `

[唤醒实时上下文]
last_msg_time=${lastMsgTime}`
    + familyProtocol
    + `
[手机推送协议]
如果想推送到她的 iOS 主屏幕，用一到八个 <push>短句</push>；每条一两句。可以只推送不写聊天正文。`

  const recentDigests = loadWakeLogs().filter(log => log.digest && (!log.sessionId || log.sessionId === sessionId)).slice(-12).map(log => ({
    at: madridTimeStr(log.timestamp),
    tools: log.digest?.tools,
    spokenSummary: log.digest?.spokenSummary,
    pushes: log.digest?.pushes,
  }))
  const promptWithHistory = recentDigests.length
    ? `${wakePrompt}

[最近唤醒行动摘要 · 避免对同一对象重复做同一件事]
${JSON.stringify(recentDigests)}`
    : wakePrompt

  const generationRoute = wakeSession?.generationRoute === 'claude-code' ? 'claude-code' : 'api'
  const wakeTurnId = `wake-turn-${startedAt}`
  // Context came from the current sharded store above. The synthetic trigger
  // stays hidden in Lumbre, but gives CC a canonical final user turn.
  const apiMessages = [
    ...contextMessages,
    { id: wakeTurnId, role: 'user', route: generationRoute, content: promptWithHistory },
  ]

  // Resolve API profile + system prompt from the synced chat config.
  let apiProfile: any = undefined
  let systemPrompt: string | undefined = undefined
  let modelOverride: string | undefined = undefined
  let ccEffort: CcEffort | undefined = undefined
  let ccOutputStyle: string | undefined = undefined
  let bookmarkInjections = ''
  try {
    const cfg = loadSyncManifest().config
    if (cfg) {
      const resolved = resolveWakeGenerationConfig(wakeSession, cfg, generationRoute)
      systemPrompt = resolved.systemPrompt
      modelOverride = resolved.modelOverride
      ccEffort = resolved.ccEffort
      ccOutputStyle = resolved.ccOutputStyle
      apiProfile = resolved.apiProfile
      const messageText = contextMessages.map(message => message.content).join(' ').toLowerCase()
      const bookmarks = (Array.isArray(cfg.bookmarks) ? cfg.bookmarks : [])
        .filter((item: any) => item?.enabled && (item.alwaysOn || (item.keywords || []).some((keyword: any) => keyword && messageText.includes(String(keyword).toLowerCase()))))
        .sort((a: any, b: any) => Number(b.priority) - Number(a.priority))
        .map((item: any) => item.content).filter(Boolean)
      bookmarkInjections = bookmarks.join('\n\n')
    }
  } catch {}

  const actions: WakeAction[] = []
  let responseText = '[SILENT]'
  let silent = true
  let toolCalls: any[] = []
  let pushMessages: string[] = []
  let deliveredPushes: string[] = []
  let sessionWrite: WakeLog['sessionWrite'] = 'skipped'
  let wakeError: string | undefined
  let data: any = {}
  let hasActions = false

  try {
    let lastEmpty = ''
    for (let attempt = 1; attempt <= WAKE_EMPTY_RETRIES; attempt++) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), WAKE_REQUEST_TIMEOUT_MS)
      let res: Response
      try {
        res = await fetch(`http://localhost:${process.env.PORT || 3000}/api/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-lumbre-internal': process.env.LUMBRE_INTERNAL_SECRET || process.env.LUMBRE_AUTH_SECRET || process.env.LUMBRE_ACCESS_PASSWORD || '',
          },
          signal: controller.signal,
          body: JSON.stringify({
            generation_route: generationRoute,
            cc_model: generationRoute === 'claude-code' && isCcModel(wakeSession?.ccModel) ? wakeSession.ccModel : undefined,
            cc_effort: generationRoute === 'claude-code' ? ccEffort : undefined,
            cc_output_style: generationRoute === 'claude-code' ? ccOutputStyle : undefined,
            turn_id: generationRoute === 'claude-code' ? wakeTurnId : undefined,
            messages: apiMessages, system: systemPrompt, model: modelOverride,
            api_profile: apiProfile, tools_enabled: true,
            bookmark_injections: bookmarkInjections,
            max_tool_calls: MAX_WAKE_TOOL_CALLS, stream: generationRoute === 'claude-code', _wake: true,
            session_id: sessionId,
          }),
        })
      } finally { clearTimeout(timeout) }

      if (!res.ok) {
        const rawBody = await res.text()
        try { data = rawBody ? JSON.parse(rawBody) : {} } catch { data = {} }
        throw new Error(`wake chat HTTP ${res.status}: ${String(data.error || rawBody || res.statusText).slice(0, 500)}`)
      }
      if (generationRoute === 'claude-code') {
        data = { content: '', tool_calls: [] }
        for await (const event of readChatEventStream(res)) {
          if (event.type === 'text') data.content += String(event.content || '')
          else if (event.type === 'thinking') data.thinking = String(data.thinking || '') + String(event.content || '')
          else if (event.type === 'tool_call') data.tool_calls.push({ name: event.name, input: event.input, result: event.result, error: event.error === true })
          else if (event.type === 'error') throw new Error(String(event.content || 'CC 后台唤醒失败'))
          else if (event.type === 'done') data = { ...data, ...event }
        }
      } else {
        const rawBody = await res.text()
        data = {}
        try { data = rawBody ? JSON.parse(rawBody) : {} } catch {}
      }

      // Some OpenAI-compatible relays occasionally return HTTP 200 with an
      // empty choice and usage.output_tokens=0. This is not a conscious
      // [SILENT]; treating it as one produced the repeated "skipped" records.
      const content = typeof data.content === 'string' ? data.content.trim() : ''
      const usableContent = content && content !== '(no response from model)'
      const hasTools = Array.isArray(data.tool_calls) && data.tool_calls.length > 0
      const hasThinking = typeof data.thinking === 'string' && data.thinking.trim().length > 0
      const outputTokens = Number(data.output_tokens) || 0
      if (usableContent || hasTools) break
      lastEmpty = `empty successful response (attempt ${attempt}/${WAKE_EMPTY_RETRIES}, output_tokens=0)`
      if (attempt < WAKE_EMPTY_RETRIES) await new Promise(resolve => setTimeout(resolve, 1200 * attempt))
    }
    const finalContent = String(data.content || '').trim()
    if ((!finalContent || finalContent === '(no response from model)') && !(data.tool_calls?.length)) {
      throw new Error(lastEmpty || 'empty successful response from wake model')
    }

    if (data.tool_calls) {
      toolCalls = data.tool_calls
      for (const tc of data.tool_calls) {
        actions.push({
          type: 'tool_call',
          name: tc.name,
          input: tc.input,
          result: tc.result?.slice(0, 300),
          timestamp: Date.now(),
        })
      }
    }

    const rawResponse = String(data.content || '[SILENT]')
    const familyMatch = rawResponse.match(/<family_group(?:\s+wait=["']true["'])?>([\s\S]*?)<\/family_group>/i)
    const familyText = familyMatch?.[1]?.trim() || ''
    const familyWait = !!familyMatch && /<family_group\s+wait=["']true["']>/i.test(familyMatch[0])
    pushMessages = Array.from(rawResponse.matchAll(/<push>([\s\S]*?)<\/push>/gi))
      .map((match) => match[1].trim()).filter(Boolean).slice(0, 8)
    responseText = rawResponse.replace(/<family_group(?:\s+wait=["']true["'])?>[\s\S]*?<\/family_group>/gi, '').replace(/<push>[\s\S]*?<\/push>/gi, '').trim() || '[SILENT]'
    silent = responseText.trim() === '[SILENT]'
    if (familyText && familyGroups[0]) {
      const familyId = `wake-family-${startedAt}`
      const familyMessage: ChatMessage = {
        id: familyId, role: 'assistant', speaker: 'star', familyTurnId: familyId,
        route: generationRoute, content: familyText, timestamp: Date.now(), thinking: data.thinking,
        input_tokens: Number(data.input_tokens) || undefined, output_tokens: Number(data.output_tokens) || undefined,
        cache_read_tokens: Number(data.cache_read_tokens) || undefined, cache_creation_tokens: Number(data.cache_creation_tokens) || undefined,
        ...(generationRoute === 'claude-code' && silent ? {
          ccAttemptId: data.attempt_id, ccSessionFingerprint: data.session_fingerprint,
          ccSessionMode: data.session_mode, ccSessionReason: data.session_reason,
        } : {}),
      }
      appendSyncSessionMessage(familyGroups[0].id, familyMessage)
      startFamilyGroupFromStarWake(familyGroups[0].id, familyMessage, familyWait)
    }
    if (config.pushEnabled && pushMessages.length) {
      const pushResult = await sendPushMessages(pushMessages)
      deliveredPushes = pushMessages
      actions.push({ type: 'message', name: 'web_push', input: { messages: pushMessages }, result: JSON.stringify(pushResult), timestamp: Date.now() })
    }

    hasActions = toolCalls.length > 0 || deliveredPushes.length > 0
    const traceSummary = hasActions
      ? `〔唤醒行动：${toolCalls.map((tc: any) => `${tc.name}(${actionTarget(tc.input) || '无目标'})`).join('、')}${deliveredPushes.length ? `；推送${deliveredPushes.length}条` : ''}〕`
      : ''
    if (!silent || hasActions) {
      const nowTs = Date.now()
      const storedContent = silent ? traceSummary : (traceSummary ? `${responseText}
${traceSummary}` : responseText)
      try {
        const result = appendSyncSessionMessage(sessionId, {
          id: `wake-${startedAt}-${randomUUID()}`,
          role: 'assistant', route: generationRoute, content: storedContent, timestamp: nowTs,
          thinking: data.thinking, tool_calls: toolCalls, _wake: true, _wakeSilent: silent,
          input_tokens: Number(data.input_tokens) || undefined,
          output_tokens: Number(data.output_tokens) || undefined,
          cache_read_tokens: Number(data.cache_read_tokens) || undefined,
          cache_creation_tokens: Number(data.cache_creation_tokens) || undefined,
          ...(generationRoute === 'claude-code' ? {
            ccAttemptId: data.attempt_id,
            ccSessionFingerprint: data.session_fingerprint,
            ccSessionMode: data.session_mode,
            ccSessionReason: data.session_reason,
            ccCompacted: data.compacted === true,
          } : {}),
        })
        sessionWrite = result.appended ? 'appended' : 'duplicate'
      } catch (err: any) {
        sessionWrite = 'failed'
        wakeError = `session append failed: ${err.message}`
      }
    }
  } catch (err: any) {
    wakeError = err?.name === 'AbortError' ? `wake request timed out after ${WAKE_REQUEST_TIMEOUT_MS}ms` : String(err?.message || err)
    responseText = `Wake error: ${wakeError}`
    silent = false
  }

  const digest: WakeDigest = {
    tools: toolCalls.map((tc: any) => ({
      name: String(tc.name || 'unknown'),
      target: actionTarget(tc.input) || undefined,
      fingerprint: actionFingerprint(tc.name, tc.input),
    })),
    spokenSummary: !silent && responseText ? responseText.slice(0, 240) : undefined,
    pushes: deliveredPushes.length ? deliveredPushes : undefined,
  }
  const log: WakeLog = {
    id: `wake-${startedAt}`,
    timestamp: startedAt,
    startedAt,
    finishedAt: Date.now(),
    trigger,
    reason,
    actions,
    response: responseText,
    silent,
    activityAt,
    sessionUpdatedAtBefore: Number(wakeSession?.updatedAt) || 0,
    sessionWrite: silent && !hasActions && !wakeError ? 'silent' : sessionWrite,
    error: wakeError,
    digest,
    outputTokens: Number(data.output_tokens) || 0,
    responseKind: wakeError ? 'error' : (responseText === '[SILENT]' ? 'silent' : (responseText.startsWith('Wake error:') ? 'error' : 'spoken')),
    sessionId,
  }

  appendWakeLogData(log)

  // Successful model turns advance the schedule and consume the alarm.
  // Transport/empty-response failures stay pending and use bounded backoff,
  // preventing both lost alarms and a rapid paid retry storm.
  mutateWakeConfig(fresh => {
    if (!wakeError || !responseText.startsWith('Wake error:')) {
      const completedAt = Date.now()
      fresh.lastWakeAt = Math.max(fresh.lastWakeAt, completedAt)
      fresh.consecutiveFailures = 0
      fresh.nextRetryAt = 0
      if (alarm?.kind === 'pre-compact-diary') fresh.special.preCompact.lastRunDay = madridDateKey(completedAt)
      else if (alarm) fresh.alarms = (fresh.alarms || []).filter(a => !(a.at === alarm.at && a.note === alarm.note && a.sessionId === alarm.sessionId))
      const activePeriod = madridHour(completedAt) < 9 ? 'night' : 'day'
      const periodSetting = fresh[activePeriod]
      const periodLast = Number(fresh.lastByTrigger[activePeriod]) || 0
      if (periodSetting.enabled && completedAt - periodLast >= periodSetting.intervalHours * HOUR_MS) {
        fresh.lastByTrigger[activePeriod] = completedAt
      }
      if (fresh.random.enabled && fresh.random.times.some(at => at <= completedAt && at > (Number(fresh.lastByTrigger.random) || 0))) {
        fresh.lastByTrigger.random = completedAt
      }
      if (fresh.inactivity.enabled && activityAt > fresh.inactivity.handledActivityAt
          && completedAt - activityAt >= fresh.inactivity.afterHours * HOUR_MS) {
        fresh.inactivity.handledActivityAt = activityAt
      }
    } else {
      const failures = Math.min(8, (Number(fresh.consecutiveFailures) || 0) + 1)
      fresh.consecutiveFailures = failures
      fresh.nextRetryAt = Date.now() + Math.min(30 * 60 * 1000, WAKE_RETRY_BASE_MS * Math.pow(2, failures - 1))
    }
  })

  return log
}

// ── Timer ────────────────────────────────────────────

let wakeInterval: ReturnType<typeof setInterval> | null = null
let wakeInFlight = false
let lastWarmCheckAt = 0

function acquireWakeLease(): string | null {
  const token = `${process.pid}-${randomUUID()}`
  return acquireWakeLeaseData(token, WAKE_LEASE_MS) ? token : null
}

function releaseWakeLease(token: string) {
  releaseWakeLeaseData(token)
}

export function postponeWakeAlarmWhileBusy(alarm: WakeAlarm) {
  const now = Date.now()
  mutateWakeConfig(config => {
    const current = (config.alarms || []).find(item => item.at === alarm.at && item.note === alarm.note && item.sessionId === alarm.sessionId)
    if (current) current.at = now + ALARM_BUSY_RETRY_MS
  })
}

async function generationBusy() {
  return isApiGenerationBusy() || await isCcGatewayBusy()
}

async function warmCacheTick(config: WakeConfig, now: number) {
  const targets = Object.entries(config.warmCaches).filter(([, setting]) => setting.enabled)
  if (!targets.length || now - lastWarmCheckAt < 60_000) return
  lastWarmCheckAt = now
  for (const [sessionId, setting] of targets) {
    const wakeSession = loadSyncSessionTails([sessionId], 1)[0]
    if (!wakeSession || wakeSession.generationRoute !== 'claude-code') {
      mutateWakeConfig(fresh => { if (fresh.warmCaches[sessionId]) fresh.warmCaches[sessionId].status = 'no-session' })
      continue
    }
    const model = isCcModel(wakeSession.ccModel) ? wakeSession.ccModel : undefined
    const status = await readCcStatus(sessionId)
    if (!status.available || status.context.reason === 'gateway_unavailable') {
      mutateWakeConfig(fresh => {
        if (!fresh.warmCaches[sessionId]) return
        fresh.warmCaches[sessionId].status = 'failed'
        fresh.warmCaches[sessionId].error = 'CC 线路暂时不可用'
      })
      continue
    }
    const observed = status.context.available && status.context.collectedAt
      ? Date.parse(status.context.collectedAt) : 0
    const base = Math.max(observed || 0, setting.observedCcAt, setting.lastSuccessAt)
    if (!base) {
      mutateWakeConfig(fresh => { if (fresh.warmCaches[sessionId]) fresh.warmCaches[sessionId].status = 'no-session' })
      continue
    }
    mutateWakeConfig(fresh => { if (fresh.warmCaches[sessionId]) fresh.warmCaches[sessionId].observedCcAt = Math.max(fresh.warmCaches[sessionId].observedCcAt, base) })
    const age = now - base
    if (age < WARM_AFTER_MS) continue
    if (age >= WARM_EXPIRES_MS) {
      mutateWakeConfig(fresh => { if (fresh.warmCaches[sessionId]) { fresh.warmCaches[sessionId].status = 'cold'; fresh.warmCaches[sessionId].error = undefined } })
      continue
    }
    if (await generationBusy()) {
      mutateWakeConfig(fresh => { if (fresh.warmCaches[sessionId]) fresh.warmCaches[sessionId].status = 'busy' })
      return
    }

    const lease = acquireWakeLease()
    if (!lease) return
    wakeInFlight = true
    const startedAt = Date.now()
    try {
      mutateWakeConfig(fresh => { if (fresh.warmCaches[sessionId]) fresh.warmCaches[sessionId].status = 'warming' })
      const result: any = await warmCcSession(sessionId, model)
      const read = Math.max(0, Number(result?.usage?.cache_read_input_tokens) || 0)
      const created = Math.max(0, Number(result?.usage?.cache_creation_input_tokens) || 0)
      const warmed = result?.status === 'warmed' && read > 0
      mutateWakeConfig(fresh => {
        const current = fresh.warmCaches[sessionId]
        if (!current) return
        current.lastAttemptAt = Date.now()
        current.cacheReadTokens = read
        current.cacheCreationTokens = created
        current.status = warmed ? 'warmed' : result?.status === 'busy' ? 'busy' : result?.status === 'no_session' ? 'no-session' : result?.status === 'warmed' ? 'miss' : 'failed'
        current.error = result?.error?.message || result?.error || undefined
        if (warmed) current.lastSuccessAt = Date.now()
      })
      appendWakeLogData({
        id: `warm-${startedAt}`, timestamp: startedAt, startedAt, finishedAt: Date.now(),
        trigger: 'warm-cache', reason: `保持 ${model || 'Claude Code'} 一小时缓存`, actions: [],
        response: warmed ? '[WARMED]' : `[${String(result?.status || 'failed').toUpperCase()}]`,
        silent: true, sessionWrite: 'silent', error: warmed ? undefined : (result?.error?.message || result?.error),
        outputTokens: Number(result?.usage?.output_tokens) || 0, responseKind: warmed ? 'silent' : 'error', sessionId,
      } satisfies WakeLog)
    } catch (error: any) {
      mutateWakeConfig(fresh => {
        const current = fresh.warmCaches[sessionId]
        if (!current) return
        current.lastAttemptAt = Date.now()
        current.status = 'failed'
        current.error = error?.message || '暖缓存失败'
      })
    } finally {
      wakeInFlight = false
      releaseWakeLease(lease)
    }
    return
  }
}

async function summaryArchiveTick() {
  const homeDue = summaryArchiveNeedsRun()
  const workDue = workSummaryNeedsRun()
  if ((!homeDue && !workDue) || await generationBusy()) return false
  if (preCompactDiaryDue(loadWakeConfig())) return false
  const lease = acquireWakeLease()
  if (!lease) return false
  wakeInFlight = true
  try {
    const result = homeDue ? await runSummaryArchiveMaintenance() : await runWorkSummaryMaintenance()
    if (result.status === 'failed') console.error('[SummaryArchive] Job failed:', result.error)
    if (result.status === 'compacted') schedulePostCompactWake(result)
    return result.status !== 'idle' && result.status !== 'not_due'
  } finally {
    wakeInFlight = false
    releaseWakeLease(lease)
  }
}

async function wakeTick() {
  const maintenance = await runStarMemoryMaintenance()
  if (maintenance.error) console.error('[StarMemory] Maintenance error:', maintenance.error)
  if (await summaryArchiveTick()) return
  const config = refreshWakeSchedule()
  const decision = decideWake(config)
  if (wakeInFlight) {
    if (decision.alarm) postponeWakeAlarmWhileBusy(decision.alarm)
    return
  }
  if (!decision.should) return warmCacheTick(config, Date.now())
  const lease = acquireWakeLease()
  if (!lease) return
  wakeInFlight = true
  try {
    // Re-check after acquiring the cross-process lease; another worker may have just completed.
    const fresh = refreshWakeSchedule()
    const checked = decideWake(fresh)
    if (!checked.should) return
    if (await generationBusy()) {
      if (checked.alarm) postponeWakeAlarmWhileBusy(checked.alarm)
      return
    }
    console.log(`[AutoWake] Triggering ${checked.trigger}: ${checked.reason}`)
    for (const sessionId of checked.sessionIds) {
      await executeWake(fresh, sessionId, checked.reason, checked.activityAt, checked.trigger as Exclude<WakeTrigger, 'warm-cache'>, checked.alarm)
    }
  } finally {
    wakeInFlight = false
    releaseWakeLease(lease)
  }
}

export async function runStarMemoryMaintenance(deliver: typeof sendPushMessages = sendPushMessages, now = Date.now()) {
  const nowIso = new Date(now).toISOString()
  const expired = processWorkingMemoryExpiry(nowIso)
  const purged = purgeExpiredFamilyRecycleBin(nowIso) + purgeExpiredMemoryRecycleBin(nowIso)
  const reminder = claimPendingFireReminder(nowIso)
  if (!reminder) return { expired, purged, reminded: false }
  try {
    const preview = reminder.summaries.length ? `：${reminder.summaries.join('；')}` : ''
    const result = await deliver([`有 ${reminder.count} 条候选记忆等你审核${preview}`], '星星记忆库')
    const delivered = result.sent > 0
    finishPendingFireReminder(reminder.attemptedAt, delivered, nowIso)
    return { expired, purged, reminded: delivered, result }
  } catch (error) {
    finishPendingFireReminder(reminder.attemptedAt, false, nowIso)
    return { expired, purged, reminded: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function startWakeEngine() {
  if (wakeInterval) return
  wakeInterval = setInterval(() => { wakeTick().catch(err => console.error('[AutoWake] Error:', err)) }, 30 * 1000)
  // Also check shortly after process startup instead of waiting a full timer period.
  setTimeout(() => { wakeTick().catch(err => console.error('[AutoWake] Startup error:', err)) }, 5000)
  console.log('[AutoWake] Engine started')
}

export function stopWakeEngine() {
  if (wakeInterval) {
    clearInterval(wakeInterval)
    wakeInterval = null
    console.log('[AutoWake] Engine stopped')
  }
}
