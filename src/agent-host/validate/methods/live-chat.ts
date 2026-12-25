// Runtime parameter validators for all `liveChat.*` agent host RPC methods.

import { isLiveChatVoice } from '@shared/live-chat'
import type { AgentId } from '@shared/thread'
import { invalidParams } from '../../errors'
import {
  agentId,
  boundedText,
  fields,
  optionalString,
  sessionId,
  string,
  TEXT_CHARS,
  type Fields,
} from '../fields'
import type { ValidatorsOf } from './types'

const MAX_SDP_CHARS = 64 * 1024
const MAX_TEXT_CHARS = 16 * 1024
const MAX_PROMPT_CHARS = 32 * 1024
const MAX_AUDIO_BASE64_CHARS = 512 * 1024
const MAX_REASON_CHARS = 512
const MAX_EXCLUDE_ACCOUNTS = 64
const MIN_SAMPLE_RATE = 8_000
const MAX_SAMPLE_RATE = 96_000

function optionalVoice(o: Fields): string | undefined {
  const value = o.voice
  if (value === undefined) return undefined
  if (!isLiveChatVoice(value)) {
    throw invalidParams('voice must be a valid voice id')
  }
  return value
}

function optionalExcludeAccountIds(o: Fields): AgentId[] | undefined {
  const value = o.excludeAccountIds
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_EXCLUDE_ACCOUNTS) {
    throw invalidParams(
      `excludeAccountIds must be a list of at most ${MAX_EXCLUDE_ACCOUNTS} agent ids`,
    )
  }
  return value.map((_, index) => agentId(value as unknown as Fields, String(index)))
}

function sampleRate(o: Fields): number {
  const value = o.sampleRate
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_SAMPLE_RATE ||
    value > MAX_SAMPLE_RATE
  ) {
    throw invalidParams(
      `sampleRate must be an integer between ${MIN_SAMPLE_RATE} and ${MAX_SAMPLE_RATE}`,
    )
  }
  return value
}

export const liveChatValidators: ValidatorsOf<'liveChat'> = {
  'liveChat.status': (params) => {
    if (params === undefined || params === null) return undefined
    const o = fields(params)
    return o.sessionId !== undefined ? { sessionId: sessionId(o) } : {}
  },
  'liveChat.voices': (params) => {
    if (params === undefined || params === null) return undefined
    const o = fields(params)
    return o.agentId !== undefined ? { agentId: agentId(o) } : {}
  },
  'liveChat.start': (params) => {
    const o = fields(params)
    const offerSdp = optionalString(o, 'offerSdp', MAX_SDP_CHARS)
    const initialTopic =
      o.initialTopic !== undefined ? boundedText(o, 'initialTopic', TEXT_CHARS) : undefined
    const preferredAccountId =
      o.preferredAccountId !== undefined ? agentId(o, 'preferredAccountId') : undefined
    const voice = optionalVoice(o)
    return {
      sessionId: sessionId(o),
      ...(offerSdp !== undefined ? { offerSdp } : {}),
      ...(initialTopic !== undefined ? { initialTopic } : {}),
      ...(preferredAccountId !== undefined ? { preferredAccountId } : {}),
      ...(voice !== undefined ? { voice } : {}),
    }
  },
  'liveChat.stop': (params) => ({
    sessionId: sessionId(fields(params)),
  }),
  'liveChat.switchAccount': (params) => {
    const o = fields(params)
    const offerSdp = optionalString(o, 'offerSdp', MAX_SDP_CHARS)
    const excludeAccountIds = optionalExcludeAccountIds(o)
    const reason = o.reason !== undefined ? boundedText(o, 'reason', MAX_REASON_CHARS) : undefined
    return {
      sessionId: sessionId(o),
      ...(offerSdp !== undefined ? { offerSdp } : {}),
      ...(excludeAccountIds !== undefined ? { excludeAccountIds } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }
  },
  'liveChat.sendText': (params) => {
    const o = fields(params)
    return {
      sessionId: sessionId(o),
      text: string(o, 'text', MAX_TEXT_CHARS),
    }
  },
  'liveChat.sendAudio': (params) => {
    const o = fields(params)
    return {
      sessionId: sessionId(o),
      pcm16Base64: string(o, 'pcm16Base64', MAX_AUDIO_BASE64_CHARS),
      sampleRate: sampleRate(o),
    }
  },
  'liveChat.dispatch': (params) => {
    const o = fields(params)
    return {
      sessionId: sessionId(o),
      prompt: string(o, 'prompt', MAX_PROMPT_CHARS),
    }
  },
}
