// Default ChatGPT subscription live chat provider backed by Codex App Server realtime RPC.

import { randomUUID } from 'node:crypto'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import {
  isLiveChatAgentEnabled,
  type LiveChatAccountInfo,
  type LiveChatAccountReason,
  type LiveChatProviderId,
  type LiveChatTransportKind,
  type LiveChatVoiceOption,
} from '@shared/live-chat'
import { harnessOf, type AgentId, type HarnessId } from '@shared/thread'
import type {
  CodexRealtimeController,
  CodexRealtimeEvent,
  CodexRealtimeTranscriptEntry,
} from '../codex/realtime'
import {
  classifyLiveChatError,
  LiveChatProviderError,
  type LiveChatProvider,
  type LiveChatProviderEvent,
  type LiveChatProviderSession,
  type LiveChatProviderStartOptions,
} from './provider'

const DEFAULT_START_TIMEOUT_MS = 20_000

const UNAVAILABLE_STATES: ReadonlySet<AgentStatus['state']> = new Set([
  'not-installed',
  'node-missing',
  'node-outdated',
])

export interface CodexLiveProviderDeps {
  listAgentStatuses(): AgentStatus[]
  ensureCodexRealtime(agentId: AgentId): Promise<CodexRealtimeController>
  defaultCwd(): string
  startTimeoutMs?: number
  createLiveId?: () => string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toProviderError(error: unknown): LiveChatProviderError {
  if (error instanceof LiveChatProviderError) return error
  const message = errorMessage(error)
  const classified = classifyLiveChatError(message)
  return new LiveChatProviderError(
    message,
    classified.kind,
    classified.retryable,
    classified.cooldownMs,
  )
}

function minRemainingPercent(limits: readonly PlanLimit[]): number | null {
  let lowest: number | null = null
  for (const limit of limits) {
    let remaining: number | null = null
    if (limit.state === 'reached' && !limit.extraUsage) {
      remaining = 0
    } else if (typeof limit.usedPercent === 'number' && Number.isFinite(limit.usedPercent)) {
      remaining = Math.max(0, Math.min(100, Math.round(100 - limit.usedPercent)))
    }
    if (remaining !== null && (lowest === null || remaining < lowest)) {
      lowest = remaining
    }
  }
  return lowest
}

function accountIneligibilityReason(
  status: AgentStatus,
  enabled: boolean,
): LiveChatAccountReason | undefined {
  if (!enabled || status.disabled === true) return 'disabled'
  if (status.signIn === 'required' || status.account?.kind === 'none') return 'signed-out'
  if (status.credentialExpired === true) return 'credential-expired'
  if (status.account?.kind !== 'account' || status.officialDisabled === true) {
    return 'no-subscription'
  }
  if (UNAVAILABLE_STATES.has(status.state)) return 'unavailable'
  return undefined
}

function formatVoiceName(id: string): string {
  if (!id) return id
  return id.charAt(0).toUpperCase() + id.slice(1)
}

function normalizeOfferSdp(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return ''
  // RFC 4566 / pion SDP parsers require CRLF line endings including a trailing CRLF.
  return `${trimmed.replace(/\r?\n/g, '\r\n')}\r\n`
}

function normalizeTranscriptRole(role: string): 'user' | 'assistant' {
  return role === 'user' ? 'user' : 'assistant'
}

function formatHandoffPrompt(
  inputTranscript: string,
  activeTranscript: readonly CodexRealtimeTranscriptEntry[],
): string {
  const direct = inputTranscript.trim()
  if (direct.length > 0) return direct
  const lines = activeTranscript
    .map((entry) => {
      const text = entry.text.trim()
      if (!text) return ''
      return `${entry.role}: ${text}`
    })
    .filter((line) => line.length > 0)
  return lines.join('\n').trim()
}

function translateCodexRealtimeEvent(event: CodexRealtimeEvent): LiveChatProviderEvent | null {
  switch (event.type) {
    case 'transcriptDelta':
      return {
        type: 'transcript_delta',
        role: normalizeTranscriptRole(event.role),
        delta: event.delta,
      }
    case 'transcriptDone':
      return {
        type: 'transcript_done',
        role: normalizeTranscriptRole(event.role),
        text: event.text,
      }
    case 'outputAudioDelta':
      return {
        type: 'audio_delta',
        pcm16Base64: event.audio.data,
        sampleRate: event.audio.sampleRate,
      }
    case 'itemAdded':
      if (event.parsed.kind === 'speechStarted') {
        return { type: 'speech_started' }
      }
      if (event.parsed.kind === 'responseCancelled') {
        return { type: 'response_cancelled' }
      }
      if (event.parsed.kind === 'handoffRequest') {
        const prompt = formatHandoffPrompt(
          event.parsed.inputTranscript,
          event.parsed.activeTranscript,
        )
        if (!prompt) return null
        return {
          type: 'handoff_request',
          handoffId: event.parsed.handoffId,
          prompt,
        }
      }
      return null
    case 'error': {
      const classified = classifyLiveChatError(event.message)
      return {
        type: 'error',
        message: event.message,
        kind: classified.kind,
        retryable: classified.retryable,
      }
    }
    case 'closed':
      return { type: 'closed', reason: event.reason }
    case 'started':
    case 'sdp':
      return null
  }
}

/** ChatGPT subscription realtime provider running over Codex App Server WebRTC signaling. */
export class CodexChatGptLiveProvider implements LiveChatProvider {
  readonly id: LiveChatProviderId = 'codex-chatgpt'
  readonly harness: HarnessId = 'codex'
  readonly transport: LiveChatTransportKind = 'webrtc'

  private readonly startTimeoutMs: number
  private readonly createLiveId: () => string

  constructor(private readonly deps: CodexLiveProviderDeps) {
    this.startTimeoutMs = deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    this.createLiveId = deps.createLiveId ?? (() => randomUUID())
  }

  listAccounts(disabledAgents: readonly AgentId[]): LiveChatAccountInfo[] {
    const accounts: LiveChatAccountInfo[] = []
    for (const status of this.deps.listAgentStatuses()) {
      if (harnessOf(status.id) !== 'codex') continue
      if (status.uninstalled || status.hidden || status.registered === false) continue
      const enabled = isLiveChatAgentEnabled(status.id, disabledAgents)
      const reason = accountIneligibilityReason(status, enabled)
      accounts.push({
        agentId: status.id,
        providerId: this.id,
        label: status.name,
        email: status.account?.email ?? null,
        enabled,
        eligible: reason === undefined,
        ...(reason ? { reason } : {}),
        remainingPercent: minRemainingPercent(status.limits),
        cooldownUntil: null,
      })
    }
    return accounts
  }

  async listVoices(
    accountId: AgentId,
  ): Promise<{ voices: LiveChatVoiceOption[]; selected: string | null }> {
    const realtime = await this.deps.ensureCodexRealtime(accountId)
    try {
      const settings = await realtime.readVoiceSettings()
      if (Array.isArray(settings.voices) && settings.voices.length > 0) {
        const voices: LiveChatVoiceOption[] = settings.voices
          .filter((voice) => typeof voice.voice === 'string' && voice.voice.length > 0)
          .map((voice) => ({
            id: voice.voice,
            name: voice.name || formatVoiceName(voice.voice),
            ...(voice.description ? { description: voice.description } : {}),
            ...(voice.accent ? { accent: voice.accent } : {}),
          }))
        if (voices.length > 0) {
          return { voices, selected: settings.selected || null }
        }
      }
    } catch {
      // Fall back to thread/realtime/listVoices when account voice settings are unavailable.
    }

    const listed = await realtime.listVoices()
    const rawList = listed.voices
    const voiceIds =
      rawList.v3 && rawList.v3.length > 0
        ? rawList.v3
        : rawList.v2.length > 0
          ? rawList.v2
          : rawList.v1
    const voices: LiveChatVoiceOption[] = voiceIds.map((id) => ({
      id,
      name: formatVoiceName(id),
    }))
    const selected = rawList.defaultV2 || rawList.defaultV1 || voiceIds[0] || null
    return { voices, selected }
  }

  async startSession(options: LiveChatProviderStartOptions): Promise<LiveChatProviderSession> {
    const offerSdp = normalizeOfferSdp(options.offerSdp)
    if (!offerSdp) {
      throw new LiveChatProviderError(
        'WebRTC offer SDP is required to start Codex realtime live chat',
        'fatal',
        false,
      )
    }

    let realtime: CodexRealtimeController
    try {
      realtime = await this.deps.ensureCodexRealtime(options.accountId)
    } catch (error) {
      throw toProviderError(error)
    }

    const cwd = options.cwd || this.deps.defaultCwd()
    let threadId: string
    try {
      const started = await realtime.startEphemeralThread({
        cwd,
        voice: options.voice,
        model: options.model,
        blockBackingTurns: true,
      })
      threadId = started.threadId
    } catch (error) {
      throw toProviderError(error)
    }

    const listeners = new Set<(event: LiveChatProviderEvent) => void>()
    let handshakeSettled = false
    let stopped = false
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    let resolveHandshake!: (sdp: string) => void
    let rejectHandshake!: (error: LiveChatProviderError) => void

    const handshake = new Promise<string>((resolve, reject) => {
      resolveHandshake = resolve
      rejectHandshake = reject
    })

    const clearTimer = (): void => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
    }

    const unsubscribe = realtime.onEvent(threadId, (event) => {
      if (!handshakeSettled) {
        if (event.type === 'sdp') {
          handshakeSettled = true
          clearTimer()
          resolveHandshake(event.sdp)
          return
        }
        if (event.type === 'error') {
          handshakeSettled = true
          clearTimer()
          const classified = classifyLiveChatError(event.message)
          rejectHandshake(
            new LiveChatProviderError(
              event.message,
              classified.kind,
              classified.retryable,
              classified.cooldownMs,
            ),
          )
          return
        }
        if (event.type === 'closed') {
          handshakeSettled = true
          clearTimer()
          const reason = event.reason || 'Codex realtime session closed during startup'
          const classified = classifyLiveChatError(reason)
          rejectHandshake(
            new LiveChatProviderError(
              reason,
              classified.kind,
              classified.retryable,
              classified.cooldownMs,
            ),
          )
          return
        }
        return
      }

      if (stopped) return
      const translated = translateCodexRealtimeEvent(event)
      if (!translated) return
      for (const listener of [...listeners]) {
        listener(translated)
      }
    })

    const cleanupOnFailure = async (): Promise<void> => {
      stopped = true
      clearTimer()
      unsubscribe()
      listeners.clear()
      await realtime.stopRealtime(threadId).catch(() => {})
    }

    timeoutHandle = setTimeout(() => {
      if (handshakeSettled) return
      handshakeSettled = true
      rejectHandshake(
        new LiveChatProviderError(
          'Timed out waiting for Codex realtime WebRTC answer SDP',
          'transient',
          true,
        ),
      )
    }, this.startTimeoutMs)

    let answerSdp: string
    try {
      const startPromise = realtime.startRealtime({
        threadId,
        version: 'v3',
        outputModality: 'audio',
        transport: { type: 'webrtc', sdp: offerSdp },
        prompt: options.systemPrompt ?? null,
        includeStartupContext: false,
        initialItems: options.initialItems ?? null,
        clientManagedHandoffs: true,
        voiceSessionId: options.voiceSessionId ?? null,
      })

      startPromise.catch((error: unknown) => {
        if (handshakeSettled) return
        handshakeSettled = true
        clearTimer()
        rejectHandshake(toProviderError(error))
      })

      answerSdp = await handshake
      await startPromise
    } catch (error) {
      await cleanupOnFailure()
      throw toProviderError(error)
    }

    const liveId = this.createLiveId()
    const providerId = this.id
    const transport = this.transport
    const accountId = options.accountId

    return {
      liveId,
      providerId,
      accountId,
      transport,
      answerSdp,
      async sendText(role, text) {
        if (stopped) return
        await realtime.appendText({ threadId, role, text })
      },
      async speak(text) {
        if (stopped) return
        await realtime.appendSpeech({ threadId, text })
      },
      async sendAudio(pcm16Base64, sampleRate) {
        if (stopped) return
        await realtime.appendAudio({
          threadId,
          audio: {
            data: pcm16Base64,
            sampleRate,
            numChannels: 1,
          },
        })
      },
      async stop() {
        if (stopped) return
        stopped = true
        clearTimer()
        unsubscribe()
        listeners.clear()
        await realtime.stopRealtime(threadId).catch(() => {})
      },
      onEvent(listener) {
        if (stopped) return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  }
}
