// Vendor-agnostic provider abstraction and error classification for Global Live Chat.

import type {
  LiveChatAccountInfo,
  LiveChatProviderId,
  LiveChatTransportKind,
  LiveChatVoiceOption,
} from '@shared/live-chat'
import type { AgentId, HarnessId } from '@shared/thread'

export type LiveChatErrorKind =
  'auth-expired' | 'rate-limit' | 'unsupported' | 'transient' | 'fatal'

export interface LiveChatErrorClassification {
  kind: LiveChatErrorKind
  retryable: boolean
  cooldownMs: number
}

const AUTH_EXPIRED_COOLDOWN_MS = 10 * 60_000
const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000
const UNSUPPORTED_COOLDOWN_MS = 30 * 60_000
const TRANSIENT_COOLDOWN_MS = 60_000
const FATAL_COOLDOWN_MS = 60_000

const AUTH_ERROR_RE =
  /\b401\b|unauthorized|invalid_api_key|sign[\s-]?in|expired|\btoken\b|requires api key/i
const RATE_LIMIT_RE = /\b429\b|rate[\s-]?limit|quota|too many|usage[\s-]?limit|capacity|exceeded/i
const UNSUPPORTED_RE = /not supported|unsupported|method not found|unknown method|\bdisabled\b/i
const TRANSIENT_RE = /timeout|timed out|econnreset|network|\b50[234]\b|\bclosed\b|disconnected/i

/** Default cooldown duration in milliseconds for each error category. */
export function defaultLiveChatCooldownMs(kind: LiveChatErrorKind): number {
  switch (kind) {
    case 'auth-expired':
      return AUTH_EXPIRED_COOLDOWN_MS
    case 'rate-limit':
      return RATE_LIMIT_COOLDOWN_MS
    case 'unsupported':
      return UNSUPPORTED_COOLDOWN_MS
    case 'transient':
      return TRANSIENT_COOLDOWN_MS
    case 'fatal':
      return FATAL_COOLDOWN_MS
  }
}

/** Classifies a provider error message into failover category, retryability, and cooldown duration. */
export function classifyLiveChatError(message: string): LiveChatErrorClassification {
  if (AUTH_ERROR_RE.test(message)) {
    return { kind: 'auth-expired', retryable: true, cooldownMs: AUTH_EXPIRED_COOLDOWN_MS }
  }
  if (RATE_LIMIT_RE.test(message)) {
    return { kind: 'rate-limit', retryable: true, cooldownMs: RATE_LIMIT_COOLDOWN_MS }
  }
  if (UNSUPPORTED_RE.test(message)) {
    return { kind: 'unsupported', retryable: true, cooldownMs: UNSUPPORTED_COOLDOWN_MS }
  }
  if (TRANSIENT_RE.test(message)) {
    return { kind: 'transient', retryable: true, cooldownMs: TRANSIENT_COOLDOWN_MS }
  }
  return { kind: 'fatal', retryable: true, cooldownMs: FATAL_COOLDOWN_MS }
}

/** Structured error thrown by live chat provider backends for account failover handling. */
export class LiveChatProviderError extends Error {
  readonly kind: LiveChatErrorKind
  readonly retryable: boolean
  readonly cooldownMs: number

  constructor(
    message: string,
    kind: LiveChatErrorKind,
    retryable = true,
    cooldownMs = defaultLiveChatCooldownMs(kind),
  ) {
    super(message)
    this.name = 'LiveChatProviderError'
    this.kind = kind
    this.retryable = retryable
    this.cooldownMs = cooldownMs
  }
}

export interface LiveChatInitialItem {
  role: 'user' | 'developer' | 'assistant'
  text: string
}

export interface LiveChatProviderStartOptions {
  accountId: AgentId
  cwd: string
  voice?: string
  model?: string
  systemPrompt?: string
  initialItems?: LiveChatInitialItem[]
  offerSdp?: string
  voiceSessionId?: string
}

export type LiveChatProviderEvent =
  | { type: 'speech_started' }
  | { type: 'response_cancelled' }
  | { type: 'transcript_delta'; role: 'user' | 'assistant'; delta: string }
  | { type: 'transcript_done'; role: 'user' | 'assistant'; text: string }
  | { type: 'audio_delta'; pcm16Base64: string; sampleRate: number }
  | { type: 'handoff_request'; handoffId: string; prompt: string }
  | { type: 'error'; message: string; kind: LiveChatErrorKind; retryable: boolean }
  | { type: 'closed'; reason: string | null }

export interface LiveChatProviderSession {
  readonly liveId: string
  readonly providerId: LiveChatProviderId
  readonly accountId: AgentId
  readonly transport: LiveChatTransportKind
  readonly answerSdp?: string
  sendText(role: 'user' | 'developer' | 'assistant', text: string): Promise<void>
  speak(text: string): Promise<void>
  sendAudio?(pcm16Base64: string, sampleRate: number): Promise<void>
  stop(): Promise<void>
  onEvent(listener: (event: LiveChatProviderEvent) => void): () => void
}

export interface LiveChatProvider {
  readonly id: LiveChatProviderId
  readonly harness: HarnessId
  readonly transport: LiveChatTransportKind
  listAccounts(disabledAgents: readonly AgentId[]): LiveChatAccountInfo[]
  listVoices(
    accountId: AgentId,
  ): Promise<{ voices: LiveChatVoiceOption[]; selected: string | null }>
  startSession(options: LiveChatProviderStartOptions): Promise<LiveChatProviderSession>
}

/** Registry of live chat backend providers indexed by provider id and harness. */
export class LiveChatProviderRegistry {
  private readonly providers = new Map<LiveChatProviderId, LiveChatProvider>()
  private readonly harnessIndex = new Map<HarnessId, LiveChatProvider>()

  register(provider: LiveChatProvider): void {
    this.providers.set(provider.id, provider)
    this.harnessIndex.set(provider.harness, provider)
  }

  get(providerId: LiveChatProviderId): LiveChatProvider | undefined {
    return this.providers.get(providerId)
  }

  byHarness(harness: HarnessId): LiveChatProvider | undefined {
    return this.harnessIndex.get(harness)
  }

  all(): LiveChatProvider[] {
    return [...this.providers.values()]
  }
}
