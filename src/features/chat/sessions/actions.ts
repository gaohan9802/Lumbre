import { normalizeReplyMode, type ReplyMode } from '@/lib/chat-reply-mode'
import { DEFAULT_CHAT_ROUTE, normalizeChatRoute, type ChatRoute } from '@/lib/chat-route'
import { isCcModel, type CcModelId } from '@/lib/cc-model'
import { DEFAULT_SETTINGS, makeChatId } from '@/features/chat/state/defaults'
import { getActiveSession, sortedSessions } from '@/features/chat/state/accessors'
import { normalizeSettings } from '@/features/chat/migrations/browser-state'
import { isBlankSession, mergeChatSessionsForSync } from '@/features/chat/sessions/merge'
import { mergeChatMessages, normalizeMessageTombstones } from '@/lib/chat-message-sync'
import { normalizeCcContextState, normalizeChatWindowConfig } from '@/lib/chat-window-config'
import { normalizeChatWindowRole, type ChatWindowRole } from '@/lib/chat-window-role'
import type { CcContextState, ChatMessage, ChatSession, ChatSettings, ChatWindowConfig, MessageVersion } from '@/features/chat/state/types'
import { BABY_CC_MODEL, DEFAULT_BABY_SYSTEM_PROMPT, isFamilyGroupSession } from '@/lib/family-group'

type ChatState = { settings: ChatSettings; messages: ChatMessage[] }
type SetChatState = (updater: (state: ChatState) => Partial<ChatState> | ChatState) => void
type ValueOrUpdater<T> = T | undefined | ((current: T | undefined) => T | undefined)

export interface SessionActions {
  setWindowRole: (id: string, role: ChatWindowRole) => void
  setGenerationRoute: (id: string, route: ChatRoute) => void
  setCcModel: (id: string, model: CcModelId) => void
  setConversationMode: (id: string, mode: ReplyMode) => void
  setWindowConfig: (id: string, config: ValueOrUpdater<ChatWindowConfig>) => void
  setCcContextState: (id: string, context: ValueOrUpdater<CcContextState>) => void
  createSession: () => string
  createFamilyGroup: (starSessionId?: string) => string
  ensureSession: (id: string, title: string, activate?: boolean) => string
  setActiveSession: (id: string) => void
  renameSession: (id: string, title: string) => void
  deleteSession: (id: string) => void
  branchFromMessage: (id: string) => string
  mergeRemote: (sessions: ChatSession[], tombstones: Record<string, number>) => void
  prependSessionMessages: (sessionId: string, messages: ChatMessage[], total: number) => void
  mergeRemoteConfig: (config: any, timestamp: number) => void
  togglePinSession: (id: string) => void
  continueSession: (tailCount?: number, sourceSessionId?: string) => string
}

const makeId = makeChatId

export function createSessionActions(set: SetChatState): SessionActions {
  return {
    setWindowRole: (id, role) => set(state => {
      const now = Date.now()
      const selected = normalizeChatWindowRole(role)
      const sessions = state.settings.sessions.map(session => {
        const nextRole = session.id === id
          ? selected
          : selected === 'work' && normalizeChatWindowRole(session.windowRole) === 'work'
            ? 'archived'
            : normalizeChatWindowRole(session.windowRole)
        if (nextRole === normalizeChatWindowRole(session.windowRole)) return session
        return {
          ...session,
          windowRole: nextRole,
          windowRoleUpdatedAt: Math.max(now, (session.windowRoleUpdatedAt || 0) + 1),
          ...(session.id === id && selected === 'work' ? {
            generationRoute: 'claude-code' as const,
            generationRouteUpdatedAt: Math.max(now, (session.generationRouteUpdatedAt || 0) + 1),
          } : {}),
          updatedAt: Math.max(now, session.updatedAt + 1),
        }
      })
      return { settings: { ...state.settings, sessions } }
    }),
    setGenerationRoute: (id, route) => set(state => {
      const sessions = state.settings.sessions.map(session => session.id === id ? {
        ...session,
        generationRoute: normalizeChatRoute(route),
        generationRouteUpdatedAt: Math.max(Date.now(), (session.generationRouteUpdatedAt || 0) + 1),
        updatedAt: Math.max(Date.now(), session.updatedAt + 1),
      } : session)
      return { settings: { ...state.settings, sessions } }
    }),
    setCcModel: (id, model) => set(state => {
      if (!isCcModel(model)) return state
      const sessions = state.settings.sessions.map(session => session.id === id ? {
        ...session,
        ccModel: model,
        ccModelUpdatedAt: Math.max(Date.now(), (session.ccModelUpdatedAt || 0) + 1),
        updatedAt: Math.max(Date.now(), session.updatedAt + 1),
      } : session)
      return { settings: { ...state.settings, sessions } }
    }),
    setConversationMode: (id, mode) => set(state => {
      const sessions = state.settings.sessions.map(session => session.id === id ? {
        ...session, conversationMode: normalizeReplyMode(mode),
        conversationModeUpdatedAt: Math.max(Date.now(), (session.conversationModeUpdatedAt || 0) + 1),
        updatedAt: Math.max(Date.now(), session.updatedAt + 1),
      } : session)
      return { settings: { ...state.settings, sessions } }
    }),
    setWindowConfig: (id, config) => set(state => {
      const sessions = state.settings.sessions.map(session => {
        if (session.id !== id) return session
        const next = typeof config === 'function' ? config(session.windowConfig) : config
        return {
          ...session,
          windowConfig: normalizeChatWindowConfig(next),
          windowConfigUpdatedAt: Math.max(Date.now(), (session.windowConfigUpdatedAt || 0) + 1),
          updatedAt: Math.max(Date.now(), session.updatedAt + 1),
        }
      })
      return { settings: { ...state.settings, sessions } }
    }),
    setCcContextState: (id, context) => set(state => {
      const sessions = state.settings.sessions.map(session => {
        if (session.id !== id) return session
        const next = typeof context === 'function' ? context(session.ccContextState) : context
        return {
          ...session,
          ccContextState: normalizeCcContextState(next),
          ccContextStateUpdatedAt: Math.max(Date.now(), (session.ccContextStateUpdatedAt || 0) + 1),
          updatedAt: Math.max(Date.now(), session.updatedAt + 1),
        }
      })
      return { settings: { ...state.settings, sessions } }
    }),
    createSession: () => {
      const id = makeId('session')
      const now = Date.now()
      set((state) => {
        const settings = normalizeSettings(state.settings)
        const nextSession = { id, title: '新的对话', messages: [], windowRole: 'chat' as const, windowRoleUpdatedAt: now, generationRoute: DEFAULT_CHAT_ROUTE, generationRouteUpdatedAt: 0, pinned: false, createdAt: now, updatedAt: now }
        return { settings: { ...settings, sessions: [nextSession, ...settings.sessions], activeSessionId: id }, messages: [] }
      })
      return id
    },

    createFamilyGroup: (starSessionId) => {
      const id = makeId('family')
      const now = Date.now()
      set(state => {
        const settings = normalizeSettings(state.settings)
        const linked = settings.sessions.find(session => session.id === starSessionId && !isFamilyGroupSession(session))
          || settings.sessions.find(session => session.id === settings.activeSessionId && !isFamilyGroupSession(session))
          || settings.sessions.find(session => !isFamilyGroupSession(session))
        if (!linked) return state
        const group: ChatSession = {
          id,
          title: '我们的家',
          familyGroup: { starSessionId: linked.id, babyName: '宝宝', updatedAt: now },
          messages: [],
          windowRole: 'chat',
          windowRoleUpdatedAt: now,
          generationRoute: 'claude-code',
          generationRouteUpdatedAt: now,
          ccModel: BABY_CC_MODEL,
          ccModelUpdatedAt: now,
          windowConfig: { systemPrompt: DEFAULT_BABY_SYSTEM_PROMPT },
          windowConfigUpdatedAt: now,
          summaryConfig: { autoEnabled: true, turnSize: 40, injectCount: 3, modeVersion: 2 },
          pinned: false,
          createdAt: now,
          updatedAt: now,
        }
        const nextSettings = { ...settings, sessions: [group, ...settings.sessions], activeSessionId: id }
        return { settings: nextSettings, messages: [] }
      })
      return id
    },

    ensureSession: (id, title, activate = true) => {
      const now = Date.now()
      set((state) => {
        const settings = normalizeSettings(state.settings)
        const existing = settings.sessions.find((session) => session.id === id)
        const sessions = existing ? settings.sessions : [{ id, title, messages: [], windowRole: 'archived' as const, windowRoleUpdatedAt: now, generationRoute: DEFAULT_CHAT_ROUTE, generationRouteUpdatedAt: 0, pinned: false, createdAt: now, updatedAt: now }, ...settings.sessions]
        const nextSettings = { ...settings, sessions, activeSessionId: activate ? id : settings.activeSessionId }
        return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
      })
      return id
    },

    setActiveSession: (id) => set((state) => {
      const settings = normalizeSettings(state.settings)
      if (!settings.sessions.some((s) => s.id === id)) return state
      const nextSettings = { ...settings, activeSessionId: id }
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    renameSession: (id, title) => set((state) => {
      const settings = normalizeSettings(state.settings)
      const sessions = settings.sessions.map((s) => s.id === id ? { ...s, title: title.trim() || '未命名对话', updatedAt: Date.now() } : s)
      const nextSettings = { ...settings, sessions }
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    deleteSession: (id) => set((state) => {
      const settings = normalizeSettings(state.settings)
      let sessions = settings.sessions.filter((s) => s.id !== id)
      if (!sessions.length) sessions = [{ id: makeId('session'), title: '新的对话', messages: [], windowRole: 'chat', windowRoleUpdatedAt: Date.now(), generationRoute: DEFAULT_CHAT_ROUTE, generationRouteUpdatedAt: 0, pinned: false, createdAt: Date.now(), updatedAt: Date.now() }]
      const activeSessionId = settings.activeSessionId === id ? sortedSessions(sessions)[0].id : settings.activeSessionId
      const tombstones = { ...settings.tombstones, [id]: Date.now() }
      const nextSettings = normalizeSettings({ ...settings, sessions, activeSessionId, tombstones })
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    branchFromMessage: (id) => {
      const newId = makeId('session')
      set((state) => {
        const settings = normalizeSettings(state.settings)
        const active = getActiveSession(settings)
        const idx = active.messages.findIndex((m) => m.id === id)
        if (idx < 0) return state
        const now = Date.now()
        const branchMessageIds = new Set(active.messages.slice(0, idx + 1).map((m) => m.id))
        const branch: ChatSession = {
          id: newId,
          windowRole: 'archived',
          windowRoleUpdatedAt: now,
          title: `${active.title} · 分支`,
          messages: active.messages.slice(0, idx + 1).map((m) => ({ ...m })),
          summaries: (active.summaries || []).filter((summary) => summary.sourceMessageIds?.length
            ? summary.sourceMessageIds.every((messageId) => branchMessageIds.has(messageId))
            : branchMessageIds.has(summary.coveredUntilMessageId)).map((summary) => ({ ...summary, id: makeId('sum'), sessionId: newId })),
          stageSummaries: [],
          generationRoute: normalizeChatRoute(active.generationRoute),
          generationRouteUpdatedAt: now,
          ccModel: active.ccModel,
          ccModelUpdatedAt: now,
          conversationMode: active.conversationMode,
          conversationModeUpdatedAt: now,
          windowConfig: active.windowConfig ? { ...active.windowConfig } : undefined,
          windowConfigUpdatedAt: now,
          summaryConfig: { ...(active.summaryConfig || { autoEnabled: true, turnSize: settings.summaryTurnSize, injectCount: settings.summaryInjectCount }), modeVersion: 2, anchorMessageId: active.messages[idx]?.id, anchorTimestamp: active.messages[idx]?.timestamp },
          pinned: false,
          createdAt: now,
          updatedAt: now,
        }
        const nextSettings = { ...settings, sessions: [branch, ...settings.sessions], activeSessionId: newId }
        return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
      })
      return newId
    },

    mergeRemote: (remoteSessions, remoteTombstones) => set((state) => {
      const settings = normalizeSettings(state.settings)
      const tombstones: Record<string, number> = { ...settings.tombstones }
      for (const [tid, ts] of Object.entries(remoteTombstones || {})) {
        tombstones[tid] = Math.max(tombstones[tid] || 0, ts as number)
      }
      const map = new Map(settings.sessions.map((s) => [s.id, s]))
      for (const rs of remoteSessions || []) {
        if (!rs?.id) continue
        const cur = map.get(rs.id)
        map.set(rs.id, cur ? mergeChatSessionsForSync(cur, rs) : rs)
      }
      let sessions = Array.from(map.values()).filter((s) => !(tombstones[s.id] && tombstones[s.id] >= (s.updatedAt || 0)))
      // drop stale blank sessions (keep the active one so a freshly created empty chat survives)
      const keepId = settings.activeSessionId
      sessions = sessions.filter((s) => s.id === keepId || !isBlankSession(s))
      if (!sessions.length) sessions = [{ id: makeId('session'), title: '新的对话', messages: [], windowRole: 'chat', windowRoleUpdatedAt: Date.now(), generationRoute: DEFAULT_CHAT_ROUTE, generationRouteUpdatedAt: 0, pinned: false, createdAt: Date.now(), updatedAt: Date.now() }]
      const activeSessionId = sessions.some((s) => s.id === settings.activeSessionId) ? settings.activeSessionId : sortedSessions(sessions)[0].id
      const nextSettings = normalizeSettings({ ...settings, sessions, activeSessionId, tombstones })
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    prependSessionMessages: (sessionId, incoming, total) => set((state) => {
      const settings = normalizeSettings(state.settings)
      const sessions = settings.sessions.map((session) => {
        if (session.id !== sessionId) return session
        const tombstones = normalizeMessageTombstones(session.messageTombstones)
        const messages = mergeChatMessages(session.messages, incoming, tombstones) as ChatMessage[]
        const messageCount = Math.max(Number(total) || 0, messages.length)
        return { ...session, messages, messageCount, partial: messages.length < messageCount }
      })
      const nextSettings = { ...settings, sessions }
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    mergeRemoteConfig: (config, ts) => set((state) => {
      const settings = normalizeSettings(state.settings)
      if (!config || !(ts > (settings.configUpdatedAt || 0))) return state
      const nextSettings = normalizeSettings({ ...settings, ...config, configUpdatedAt: ts })
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    togglePinSession: (id) => set((state) => {
      const settings = normalizeSettings(state.settings)
      const sessions = settings.sessions.map((s) => s.id === id ? { ...s, pinned: !s.pinned, updatedAt: Date.now() } : s)
      const nextSettings = { ...settings, sessions }
      return { settings: nextSettings, messages: getActiveSession(nextSettings)?.messages || [] }
    }),

    continueSession: (tailCount = 50, sourceSessionId) => {
      const id = makeId('session')
      const now = Date.now()
      set((state) => {
        const settings = normalizeSettings(state.settings)
        const active = settings.sessions.find(session => session.id === sourceSessionId) || getActiveSession(settings)
        const tail = active.messages.slice(-Math.max(1, tailCount)).map((m) => ({
          ...m,
          images: m.images ? [...m.images] : undefined,
          attachments: m.attachments ? m.attachments.map(file => ({ ...file })) : undefined,
          versions: m.versions ? m.versions.map((v) => ({ ...v, bubbleLayout: v.bubbleLayout ? { ...v.bubbleLayout, segments: v.bubbleLayout.segments.map(segment => ({ ...segment })) } : undefined })) : undefined,
          tool_calls: m.tool_calls ? m.tool_calls.map((tc) => ({ ...tc, input: { ...tc.input } })) : undefined,
          content_blocks: m.content_blocks ? m.content_blocks.map((block) => ({ ...block, input: block.input ? { ...block.input } : undefined })) : undefined,
          bubbleLayout: m.bubbleLayout ? { ...m.bubbleLayout, segments: m.bubbleLayout.segments.map(segment => ({ ...segment })) } : undefined,
        }))
        const nextSession: ChatSession = {
          id,
          windowRole: normalizeChatWindowRole(active.windowRole),
          windowRoleUpdatedAt: now,
          title: `${active.title || '对话'} · 续窗`,
          messages: tail,
          summaries: (active.summaries || []).slice(-(active.summaryConfig?.injectCount || settings.summaryInjectCount)).map((summary, index, copied) => ({ ...summary, id: makeId('sum'), sessionId: id, coveredUntilMessageId: index === copied.length - 1 ? (tail[tail.length - 1]?.id || summary.coveredUntilMessageId) : summary.coveredUntilMessageId })),
          stageSummaries: [],
          generationRoute: normalizeChatRoute(active.generationRoute),
          generationRouteUpdatedAt: now,
          ccModel: active.ccModel,
          ccModelUpdatedAt: now,
          conversationMode: active.conversationMode,
          conversationModeUpdatedAt: now,
          windowConfig: active.windowConfig ? { ...active.windowConfig } : undefined,
          windowConfigUpdatedAt: now,
          summaryConfig: { ...(active.summaryConfig || { autoEnabled: true, turnSize: settings.summaryTurnSize, injectCount: settings.summaryInjectCount }), modeVersion: 2, anchorMessageId: tail[tail.length - 1]?.id, anchorTimestamp: tail[tail.length - 1]?.timestamp },
          pinned: false,
          createdAt: now,
          updatedAt: now,
          messageCount: tail.length,
        }
        const nextRole = normalizeChatWindowRole(active.windowRole)
        const sessions = nextRole !== 'work' ? settings.sessions : settings.sessions.map(session =>
          normalizeChatWindowRole(session.windowRole) === 'work'
            ? { ...session, windowRole: 'archived' as const, windowRoleUpdatedAt: now, updatedAt: Math.max(now, session.updatedAt + 1) }
            : session)
        const nextSettings = { ...settings, sessions: [nextSession, ...sessions], activeSessionId: id }
        return { settings: nextSettings, messages: tail }
      })
      return id
    },
  }
}
