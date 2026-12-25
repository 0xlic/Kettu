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
