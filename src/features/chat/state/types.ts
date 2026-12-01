import type { ReplyMode } from '@/lib/chat-reply-mode'
import type { ChatRoute } from '@/lib/chat-route'
import type { CcEffort } from '@/lib/cc-model'
import type { SharedCard } from '@/lib/share'
import type { MessageRequestAudit } from '@/lib/chat-receipt'
import type { ChatWindowRole } from '@/lib/chat-window-role'
import type { FamilyActor, FamilyGroupConfig, FamilyRecipient } from '@/lib/family-group'

export interface ContentBlock {
  type: 'thinking' | 'text' | 'tool_call'
  content?: string
  presentation?: 'bubble' | 'action'
  callId?: string
  name?: string
  input?: Record<string, any>
  result?: string
  pending?: boolean
}

export interface BubbleSegment {
  blockIndex: number
  start: number
  end: number
  kind: 'text' | 'code' | 'list' | 'quote' | 'table'
}

export interface BubbleLayout {
  version: 2
  segments: BubbleSegment[]
}

export interface MessageVersion {
  route?: ChatRoute
  ccAttemptId?: string
  ccSessionFingerprint?: string
  ccSessionMode?: 'bootstrap' | 'resume' | 'rebase'
  ccSessionReason?: string
  ccCompacted?: boolean
  ccGenerationState?: 'pending' | 'settled'
  replyMode?: ReplyMode
  bubbleLayout?: BubbleLayout
  content: string
  thinking?: string
  timestamp: number
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_creation_tokens?: number
  request_audit?: MessageRequestAudit
  tool_calls?: { name: string; input: Record<string, any>; result: string }[]
  content_blocks?: ContentBlock[]
  sharedCard?: SharedCard
  providerId?: string
  modelId?: string
}

export interface ChatAttachment {
  name: string
  type: string
  size: number
  text: string
}

export interface ChatMessage extends MessageVersion {
  id: string
  role: 'user' | 'assistant'
  speaker?: 'fire' | FamilyActor
  familyTurnId?: string
  familyRecipient?: FamilyRecipient
  familyFollowup?: number
  transport?: 'wechat' | 'stackchan'
  transportBatchId?: string
  transportExternalId?: string
  images?: string[]
  attachments?: ChatAttachment[]
  sharedCard?: SharedCard
  versions?: MessageVersion[]
  versionIndex?: number
}

export type ApiProvider = 'anthropic' | 'openai-compatible'

export interface ProviderModel {
  id: string
  name?: string
  ownedBy?: string
  created?: number
  enabled: boolean
  inputPrice?: number
  outputPrice?: number
  cachePrice?: number
}

export interface ApiProfile {
  id: string
  name: string
  provider: ApiProvider
  defaultModel: string
  models: ProviderModel[]
  lastFetchedAt?: number
  credentialConfigured?: boolean
  upstreamOrigin?: string
}

export interface ChatSummary {
  id: string
  sessionId: string
  startAt: number
  endAt: number
  createdAt: number
  turnCount: number
  messageCount?: number
  sourceMessageIds?: string[]
  coveredUntilMessageId: string
  eventSummary: string
  locked?: boolean
  needsCorrection?: boolean
  editedAt?: number
}

export interface StageSummary {
  id: string
  sessionId: string
  createdAt: number
  startAt: number
  endAt: number
  sourceSummaryIds: string[]
  title: string
  content: string
  locked?: boolean
  needsCorrection?: boolean
  editedAt?: number
}

export interface SessionSummaryConfig {
  autoEnabled: boolean
  turnSize: 20 | 30 | 40
  injectCount: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10
  profileId?: string
  modelId?: string
  modeVersion?: 2
  anchorMessageId?: string
  anchorTimestamp?: number
}

export interface ChatWindowConfig {
  systemPrompt?: string
  apiProfileId?: string
  apiModelId?: string
  ccEffort?: CcEffort
}

export interface CcContextState {
  warningLevel?: 55 | 70 | 85 | 95
  lastCompaction?: {
    at: number
    source: 'automatic' | 'manual'
    beforeTokens?: number
    afterTokens?: number
  }
}

export interface ChatSession {
  familyGroup?: FamilyGroupConfig
  windowRole?: ChatWindowRole
  windowRoleUpdatedAt?: number
  generationRoute?: ChatRoute
  generationRouteUpdatedAt?: number
  ccModel?: string
  ccModelUpdatedAt?: number
  conversationMode?: ReplyMode
  conversationModeUpdatedAt?: number
  windowConfig?: ChatWindowConfig
  windowConfigUpdatedAt?: number
  ccContextState?: CcContextState
  ccContextStateUpdatedAt?: number
  id: string
  title: string
  messages: ChatMessage[]
  messageTombstones?: Record<string, number>
  pinned: boolean
  createdAt: number
  lastUserMessageAt?: number
  updatedAt: number
  partial?: boolean
  messageCount?: number
  summaries?: ChatSummary[]
  stageSummaries?: StageSummary[]
  summaryRevision?: number
  summaryConfig?: SessionSummaryConfig
}

export interface ChatAppearance {
  userAvatar?: string
  assistantAvatar?: string
  userBubbleFrosted?: boolean
  userBubbleBlur?: number
  userBubbleFrostedNight?: boolean
  userBubbleBlurNight?: number
  aiBubbleFrosted?: boolean
  aiBubbleBlur?: number
  aiBubbleFrostedNight?: boolean
  aiBubbleBlurNight?: number

  bgImage: string
  bgOpacity: number
  userBubbleColor: string
  userBubbleOpacity: number
  aiBubbleColor: string
  aiBubbleOpacity: number
  userBubbleColorNight: string
  userBubbleOpacityNight: number
  aiBubbleColorNight: string
  aiBubbleOpacityNight: number
}

export interface Bookmark {
  id: string
  name: string
  keywords: string[]
  content: string
  position: 'start' | 'end'
  scanDepth: number
  priority: number
  alwaysOn: boolean
  enabled: boolean
}

export interface ChatSettings {
  systemPrompt: string
  ccOpus46OutputStyle: string
  ccOpus55SystemPrompt: string
  contextLength: number
  model: string
  ccEffort: CcEffort
  thinkingBudget: number
  temperature: number
  streamEnabled: boolean
  promptCaching: boolean
  appearance: ChatAppearance
  activeProfileId: string
  apiProfiles: ApiProfile[]
  activeSessionId: string
  sessions: ChatSession[]
  tombstones: Record<string, number>
  starStatus?: { text: string; timestamp: number; msgCount?: number }
  bookmarks: Bookmark[]
  summaryTurnSize: 20 | 30 | 40
  summaryInjectCount: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10
  configUpdatedAt: number
}
