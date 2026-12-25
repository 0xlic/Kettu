// Shared types, RPC contract, host events, and pure helpers for Global Live Realtime Conversation.

import type { AgentId, HarnessId } from './thread'

/** Provider backend id for live chat (extensible to future 'openai-api' | 'gemini-live'). */
export type LiveChatProviderId = 'codex-chatgpt'

/** Media transport negotiated for a live chat session. */
export type LiveChatTransportKind = 'webrtc' | 'pcm-stream'

export interface LiveChatVoiceOption {
  id: string
  name: string
  description?: string
  accent?: string
}

export type LiveChatAccountReason =
  'disabled' | 'no-subscription' | 'signed-out' | 'credential-expired' | 'cooldown' | 'unavailable'

export interface LiveChatAccountInfo {
  agentId: AgentId
  providerId: LiveChatProviderId
  label: string
  email: string | null
  enabled: boolean
  eligible: boolean
  reason?: LiveChatAccountReason
  remainingPercent?: number | null
  cooldownUntil?: number | null
}

export interface LiveChatPoolStatus {
  enabled: boolean
  available: boolean
  activeAccountId: AgentId | null
  activeSessionId: string | null
  accounts: LiveChatAccountInfo[]
}

export type LiveChatState = 'idle' | 'connecting' | 'listening' | 'speaking' | 'switching' | 'error'

export type LiveChatTranscriptRole = 'user' | 'assistant' | 'system'

export interface LiveChatTranscriptEntry {
  id: string
  role: LiveChatTranscriptRole
  text: string
  final: boolean
  dispatched?: boolean
  timestamp: number
}

export interface LiveChatSwitchNotice {
  accountId: AgentId
  reason: string
}

export interface LiveChatStartParams {
  sessionId: string
  offerSdp?: string
  initialTopic?: string
  preferredAccountId?: AgentId
  voice?: string
}

export interface LiveChatStartResult {
  liveId: string
  transport: LiveChatTransportKind
  answerSdp?: string
  accountId: AgentId
  accountLabel: string
  providerId: LiveChatProviderId
  switchedFrom?: LiveChatSwitchNotice | null
}

export interface LiveChatSwitchAccountParams {
  sessionId: string
  offerSdp?: string
  excludeAccountIds?: AgentId[]
  reason?: string
}

export const LIVE_CHAT_METHODS = [
  'liveChat.status',
  'liveChat.voices',
  'liveChat.start',
  'liveChat.stop',
  'liveChat.switchAccount',
  'liveChat.sendText',
  'liveChat.sendAudio',
  'liveChat.dispatch',
] as const

export interface LiveChatHostContract {
  'liveChat.status': {
    params: { sessionId?: string } | undefined
    result: LiveChatPoolStatus
  }
  'liveChat.voices': {
    params: { agentId?: AgentId } | undefined
    result: { voices: LiveChatVoiceOption[]; selected: string | null }
  }
  'liveChat.start': {
    params: LiveChatStartParams
    result: LiveChatStartResult
  }
  'liveChat.stop': {
    params: { sessionId: string }
    result: { stopped: boolean }
  }
  'liveChat.switchAccount': {
    params: LiveChatSwitchAccountParams
    result: LiveChatStartResult
  }
  'liveChat.sendText': {
    params: { sessionId: string; text: string }
    result: { ok: boolean }
  }
  'liveChat.sendAudio': {
    params: { sessionId: string; pcm16Base64: string; sampleRate: number }
    result: { ok: boolean }
  }
  'liveChat.dispatch': {
    params: { sessionId: string; prompt: string }
    result: { dispatched: boolean; error?: string }
  }
}

export type LiveChatHostEvent =
  | {
      type: 'liveChat.state'
      sessionId: string
      liveId: string
      state: LiveChatState
      accountId: AgentId
      accountLabel: string
      error?: string | null
      switchedFrom?: LiveChatSwitchNotice | null
    }
  | {
      type: 'liveChat.transcript'
      sessionId: string
      liveId: string
      entryId: string
      role: LiveChatTranscriptRole
      delta?: string
      text?: string
      final: boolean
      dispatched?: boolean
    }
  | {
      type: 'liveChat.audioDelta'
      sessionId: string
      liveId: string
      pcm16Base64: string
      sampleRate: number
    }
  | {
      type: 'liveChat.handoff'
      sessionId: string
      liveId: string
      handoffId: string
      prompt: string
      dispatched: boolean
    }
  | {
      type: 'liveChat.failoverRequired'
      sessionId: string
      liveId: string
      failedAccountId: AgentId
      reason: string
    }
  | {
      type: 'liveChat.closed'
      sessionId: string
      liveId: string
      reason: string | null
    }

export type LiveChatCommand = { kind: 'start'; topic: string } | { kind: 'stop' }

const LIVE_CHAT_CMD_RE = /^\/chat(?:\s+([\s\S]*))?$/i
const LIVE_CHAT_STOP_WORDS: ReadonlySet<string> = new Set(['stop', 'off', 'end', 'close'])

/** Parses a slash command targeting live chat (`/chat`, `/chat stop`, `/chat <topic>`). */
export function parseLiveChatCommand(text: string): LiveChatCommand | null {
  const match = LIVE_CHAT_CMD_RE.exec(text.trim())
  if (!match) return null
  const rest = (match[1] ?? '').trim()
  if (LIVE_CHAT_STOP_WORDS.has(rest.toLowerCase())) return { kind: 'stop' }
  return { kind: 'start', topic: rest }
}

/** True when `text` is a valid `/chat` slash command. */
export function isLiveChatCommand(text: string): boolean {
  return parseLiveChatCommand(text) !== null
}

const MAX_END_INTENT_CHARS = 28
const EDGE_PUNCTUATION_RE = /^[\s，。！？、,.!?~～…]+|[\s，。！？、,.!?~～…]+$/g
const LEADING_FILLER_RE =
  /^(?:好了|行了|行|好的|好吧|嗯|呃|额|那就|那|可以了|没问题了|没事了|算了|okay|ok|all right|alright|well|so)[\s，。！？、,.!?~～…]*/i

const LIVE_CHAT_END_PATTERNS: readonly RegExp[] = [
  /^(?:你可以|你能|你就|请你|请|你)?(?:先)?退下(?:吧|了|了吧)?$/,
  /^(?:先)?(?:挂了|挂了吧|挂断(?:吧|通话|语音|对话)?)$/,
  /^(?:可以|请|帮我|把)?(?:结束|关闭|退出|停掉|停止)(?:这个|当前|这次|一下)?(?:实时对话|语音对话|语音聊天|语音|对话|聊天|通话|chat)(?:吧|了|了吧)?$/i,
  /^(?:先这样|就这样|不聊了|拜拜|再见)(?:吧|了|了吧)?$/,
  /^(?:bye|goodbye|good bye|hang up|you can go(?: now)?|dismissed|(?:end|stop|close)(?: the)?(?: live| voice)? (?:call|chat))$/i,
]

/**
 * Recognizes concise spoken call-ending remarks (e.g. "you can go", "hang up", or Chinese
 * equivalents like dismissing/ending the voice session) while avoiding false positives on longer
 * task discussions that merely mention closing or dismissing something.
 */
export function isLiveChatEndIntent(text: string): boolean {
  let normalized = text.replace(EDGE_PUNCTUATION_RE, '')
  if (!normalized) return false
  for (let i = 0; i < 4; i += 1) {
    const stripped = normalized.replace(LEADING_FILLER_RE, '').replace(EDGE_PUNCTUATION_RE, '')
    if (stripped === normalized) break
    normalized = stripped
    if (!normalized) return false
  }
  if (normalized.length > MAX_END_INTENT_CHARS) return false
  return LIVE_CHAT_END_PATTERNS.some((pattern) => pattern.test(normalized))
}

/** Close reasons that represent an intentional or normal end of a live chat call. */
export const LIVE_CHAT_NORMAL_CLOSE_REASONS: ReadonlySet<string> = new Set([
  'user_stopped',
  'voice_ended',
  'session_removed',
  'replaced',
  'account_switch',
  'host_shutdown',
])

/** Whether `harness` can participate in the live chat account pool (extensible to future harnesses). */
export function isLiveChatSupportedHarness(harness: HarnessId): boolean {
  return harness === 'codex'
}

/** Whether `agentId` has not been excluded from the live chat account pool. */
export function isLiveChatAgentEnabled(
  agentId: AgentId,
  disabledAgents: readonly AgentId[],
): boolean {
  return !disabledAgents.includes(agentId)
}

/** Maximum character length for a stored preferred live chat voice id. */
export const LIVE_CHAT_VOICE_MAX_CHARS = 64

/** True when `value` is a valid stored live chat voice id (empty string or <= 64 chars, no control chars). */
export function isLiveChatVoice(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= LIVE_CHAT_VOICE_MAX_CHARS &&
    !/[\p{Cc}]/u.test(value)
  )
}

/** Settings validator for `general.liveChatVoice`. */
export function checkLiveChatVoice(value: unknown, path: string): string | null {
  return isLiveChatVoice(value)
    ? null
    : `"${path}" must be a string of at most ${LIVE_CHAT_VOICE_MAX_CHARS} characters`
}
