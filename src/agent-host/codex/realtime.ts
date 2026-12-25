// Codex App Server experimental realtime JSON-RPC protocol types, defensive notification parser,
// and controller for managing thread-scoped realtime sessions and ephemeral realtime threads.

import { isRecord } from './configured-mcp'
import type { JsonValue, ThreadResponse } from './protocol'

export type CodexRealtimeVersion = 'v1' | 'v2' | 'v3'

export type CodexRealtimeOutputModality = 'audio' | 'text'

export type CodexRealtimeRole = 'user' | 'developer' | 'assistant'

export type CodexRealtimeResponseHandoffMode = 'thinking' | 'commentary' | 'bemTags'

export type CodexRealtimeTransport =
  { type: 'webrtc'; sdp: string } | { type: 'websocket' } | { type: 'existingCall'; callId: string }

export interface CodexRealtimeInitialItem {
  role: CodexRealtimeRole
  text: string
}

export interface CodexRealtimeStartParams {
  threadId: string
  outputModality: CodexRealtimeOutputModality
  transport?: CodexRealtimeTransport | null
  version?: CodexRealtimeVersion | null
  model?: string | null
  prompt?: string | null
  includeStartupContext?: boolean | null
  initialItems?: readonly CodexRealtimeInitialItem[] | null
  clientManagedHandoffs?: boolean | null
  delegationAckFiller?: boolean | null
  voiceSessionId?: string | null
  realtimeSessionId?: string | null
  realtimeStartInstructions?: string | null
  realtimeEndInstructions?: string | null
  codexResponsesAsItems?: boolean | null
  codexResponseItemPrefix?: string | null
  codexResponseHandoffMode?: CodexRealtimeResponseHandoffMode | null
  backendReasoningStatus?: boolean
  flushTranscriptTailOnSessionEnd?: boolean | null
}

export interface CodexRealtimeAudioChunk {
  data: string
  sampleRate: number
  numChannels: number
  samplesPerChannel?: number | null
  itemId?: string | null
}

export interface CodexRealtimeAppendTextParams {
  threadId: string
  text: string
  role: CodexRealtimeRole
}

export interface CodexRealtimeAppendSpeechParams {
  threadId: string
  text: string
}

export interface CodexRealtimeAppendAudioParams {
  threadId: string
  audio: CodexRealtimeAudioChunk
}

export interface CodexRealtimeVoicesList {
  v1: string[]
  v2: string[]
  v3?: string[]
  defaultV1: string
  defaultV2: string
}

export interface CodexRealtimeListVoicesResponse {
  voices: CodexRealtimeVoicesList
}

export interface CodexVoiceOption {
  voice: string
  name: string
  description: string | null
  accent: string | null
  previewUrl: string | null
}

export interface CodexVoiceSettingsResponse {
  selected: string
  voices: CodexVoiceOption[]
}

export interface CodexRealtimeTranscriptEntry {
  role: string
  text: string
}

export type CodexRealtimeParsedItem =
  | { kind: 'speechStarted' }
  | { kind: 'responseCancelled' }
  | {
      kind: 'handoffRequest'
      handoffId: string
      itemId: string | null
      inputTranscript: string
      activeTranscript: CodexRealtimeTranscriptEntry[]
    }
  | { kind: 'unknown'; itemType: string | null }

export type CodexRealtimeEvent =
  | {
      type: 'started'
      realtimeSessionId: string | null
      version: CodexRealtimeVersion
    }
  | {
      type: 'sdp'
      sdp: string
    }
  | {
      type: 'transcriptDelta'
      role: string
      delta: string
    }
  | {
      type: 'transcriptDone'
      role: string
      text: string
    }
  | {
      type: 'outputAudioDelta'
      audio: CodexRealtimeAudioChunk
    }
  | {
      type: 'itemAdded'
      item: JsonValue
      parsed: CodexRealtimeParsedItem
    }
  | {
      type: 'error'
      message: string
    }
  | {
      type: 'closed'
      reason: string | null
    }

export interface CodexRealtimeNotification {
  threadId: string
  event: CodexRealtimeEvent
}

export type CodexRealtimeEventListener = (event: CodexRealtimeEvent) => void

export interface CodexRealtimeEphemeralThreadOptions {
  cwd: string
  voice?: string
  model?: string
  /** Interrupts unexpected backing turns started on this ephemeral thread. Defaults to `true`. */
  blockBackingTurns?: boolean
}

export interface CodexRealtimeRpc {
  request<T>(method: string, params?: unknown): Promise<T>
  log?(level: 'info' | 'warn' | 'error', message: string): void
}

const REALTIME_METHOD_PREFIX = 'thread/realtime/'

function isRealtimeVersion(value: unknown): value is CodexRealtimeVersion {
  return value === 'v1' || value === 'v2' || value === 'v3'
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function finitePositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseAudioChunk(raw: unknown): CodexRealtimeAudioChunk | null {
  if (!isRecord(raw)) return null
  if (typeof raw.data !== 'string') return null
  const sampleRate = finitePositiveNumber(raw.sampleRate)
  const numChannels = finitePositiveNumber(raw.numChannels)
  if (sampleRate === null || numChannels === null) return null
  return {
    data: raw.data,
    sampleRate,
    numChannels,
    samplesPerChannel: finiteNumberOrNull(raw.samplesPerChannel),
    itemId: typeof raw.itemId === 'string' ? raw.itemId : null,
  }
}

function parseTranscriptEntries(raw: unknown): CodexRealtimeTranscriptEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: CodexRealtimeTranscriptEntry[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.role !== 'string' || typeof item.text !== 'string') continue
    entries.push({ role: item.role, text: item.text })
  }
  return entries
}

/** Extracts structured semantics from a raw `thread/realtime/itemAdded` payload. */
export function parseCodexRealtimeItem(item: JsonValue): CodexRealtimeParsedItem {
  if (!isRecord(item)) return { kind: 'unknown', itemType: null }
  const itemType = typeof item.type === 'string' ? item.type : null
  if (itemType === 'input_audio_buffer.speech_started') {
    return { kind: 'speechStarted' }
  }
  if (itemType === 'response.cancelled') {
    return { kind: 'responseCancelled' }
  }
  if (itemType === 'handoff_request') {
    const handoffId = nonEmptyString(item.handoff_id) ?? nonEmptyString(item.handoffId)
    if (!handoffId) return { kind: 'unknown', itemType }
    const itemId = nonEmptyString(item.item_id) ?? nonEmptyString(item.itemId)
    const rawInput =
      typeof item.input_transcript === 'string'
        ? item.input_transcript
        : typeof item.inputTranscript === 'string'
          ? item.inputTranscript
          : ''
    const rawActive =
      item.active_transcript !== undefined ? item.active_transcript : item.activeTranscript
    return {
      kind: 'handoffRequest',
      handoffId,
      itemId,
      inputTranscript: rawInput,
      activeTranscript: parseTranscriptEntries(rawActive),
    }
  }
  return { kind: 'unknown', itemType }
}

/**
 * Defensively validates and parses a Codex `thread/realtime/*` JSON-RPC notification.
 * Never throws on malformed upstream JSON; returns `null` when unrecognized or invalid.
 */
export function parseCodexRealtimeNotification(
  method: string,
  params: unknown,
): CodexRealtimeNotification | null {
  if (!method.startsWith(REALTIME_METHOD_PREFIX) || !isRecord(params)) return null
  const threadId = nonEmptyString(params.threadId)
  if (!threadId) return null

  switch (method) {
    case 'thread/realtime/started': {
      if (!isRealtimeVersion(params.version)) return null
      const realtimeSessionId =
        typeof params.realtimeSessionId === 'string' ? params.realtimeSessionId : null
      return {
        threadId,
        event: { type: 'started', realtimeSessionId, version: params.version },
      }
    }
    case 'thread/realtime/sdp': {
      const sdp = nonEmptyString(params.sdp)
      if (!sdp) return null
      return { threadId, event: { type: 'sdp', sdp } }
    }
    case 'thread/realtime/transcript/delta': {
      if (typeof params.role !== 'string' || typeof params.delta !== 'string') return null
      return {
        threadId,
        event: { type: 'transcriptDelta', role: params.role, delta: params.delta },
      }
    }
    case 'thread/realtime/transcript/done': {
      if (typeof params.role !== 'string' || typeof params.text !== 'string') return null
      return {
        threadId,
        event: { type: 'transcriptDone', role: params.role, text: params.text },
      }
    }
    case 'thread/realtime/outputAudio/delta': {
      const audio = parseAudioChunk(params.audio)
      if (!audio) return null
      return { threadId, event: { type: 'outputAudioDelta', audio } }
    }
    case 'thread/realtime/itemAdded': {
      if (!('item' in params) || params.item === undefined) return null
      const item = params.item as JsonValue
      return {
        threadId,
        event: { type: 'itemAdded', item, parsed: parseCodexRealtimeItem(item) },
      }
    }
    case 'thread/realtime/error': {
      if (typeof params.message !== 'string') return null
      return { threadId, event: { type: 'error', message: params.message } }
    }
    case 'thread/realtime/closed': {
      const reason = typeof params.reason === 'string' ? params.reason : null
      return { threadId, event: { type: 'closed', reason } }
    }
    default:
      return null
  }
}

function extractTurnId(params: Record<string, unknown>): string | null {
  const turn = params.turn
  if (!isRecord(turn)) return null
  return nonEmptyString(turn.rootTurnId) ?? nonEmptyString(turn.id)
}

/**
 * Manages Codex App Server realtime JSON-RPC calls, ephemeral realtime threads,
 * per-thread event dispatch, and backing-turn interruption guards.
 */
export class CodexRealtimeController {
  private readonly ephemeralThreads = new Set<string>()
  private readonly blockedTurnThreads = new Set<string>()
  private readonly listeners = new Map<string, Set<CodexRealtimeEventListener>>()

  constructor(private readonly rpc: CodexRealtimeRpc) {}

  isEphemeralThread(threadId: string): boolean {
    return this.ephemeralThreads.has(threadId)
  }

  /**
   * Starts a read-only, untrusted ephemeral Codex thread scoped to OpenAI's realtime backend
   * so live voice sessions never persist rollouts or modify workspace files.
   */
  async startEphemeralThread(
    options: CodexRealtimeEphemeralThreadOptions,
  ): Promise<{ threadId: string }> {
    const voice = options.voice?.trim() || undefined
    const model = options.model?.trim() || undefined
    const params: Record<string, unknown> = {
      ephemeral: true,
      modelProvider: 'openai',
      approvalPolicy: 'untrusted',
      sandbox: 'read-only',
      cwd: options.cwd,
      ...(model ? { model } : {}),
      ...(voice ? { config: { realtime: { voice } } } : {}),
    }
    const response = await this.rpc.request<ThreadResponse>('thread/start', params)
    const threadId = nonEmptyString(response?.thread?.id)
    if (!threadId) {
      throw new Error('Codex thread/start did not return a thread id for realtime session')
    }
    this.ephemeralThreads.add(threadId)
    if (options.blockBackingTurns !== false) {
      this.blockedTurnThreads.add(threadId)
    }
    return { threadId }
  }

  async startRealtime(params: CodexRealtimeStartParams): Promise<void> {
    await this.rpc.request('thread/realtime/start', params)
  }

  async stopRealtime(threadId: string): Promise<void> {
    try {
      await this.rpc.request('thread/realtime/stop', { threadId })
    } finally {
      this.ephemeralThreads.delete(threadId)
      this.blockedTurnThreads.delete(threadId)
      this.listeners.delete(threadId)
    }
  }

  async appendText(params: CodexRealtimeAppendTextParams): Promise<void> {
    await this.rpc.request('thread/realtime/appendText', {
      threadId: params.threadId,
      text: params.text,
      role: params.role,
    })
  }

  async appendSpeech(params: CodexRealtimeAppendSpeechParams): Promise<void> {
    await this.rpc.request('thread/realtime/appendSpeech', {
      threadId: params.threadId,
      text: params.text,
    })
  }

  async appendAudio(params: CodexRealtimeAppendAudioParams): Promise<void> {
    await this.rpc.request('thread/realtime/appendAudio', {
      threadId: params.threadId,
      audio: {
        data: params.audio.data,
        sampleRate: params.audio.sampleRate,
        numChannels: params.audio.numChannels,
        samplesPerChannel: params.audio.samplesPerChannel ?? null,
        itemId: params.audio.itemId ?? null,
      },
    })
  }

  async listVoices(): Promise<CodexRealtimeListVoicesResponse> {
    return this.rpc.request<CodexRealtimeListVoicesResponse>('thread/realtime/listVoices', {})
  }

  async readVoiceSettings(spokenLanguage?: string): Promise<CodexVoiceSettingsResponse> {
    const params = spokenLanguage !== undefined ? { spokenLanguage } : {}
    return this.rpc.request<CodexVoiceSettingsResponse>('account/voiceSettings/read', params)
  }

  onEvent(threadId: string, listener: CodexRealtimeEventListener): () => void {
    let set = this.listeners.get(threadId)
    if (!set) {
      set = new Set()
      this.listeners.set(threadId, set)
    }
    set.add(listener)
    return () => {
      const current = this.listeners.get(threadId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(threadId)
    }
  }

  /**
   * Handles realtime notifications and guards tracked ephemeral realtime threads.
   * Returns `true` when the notification was consumed and must not reach regular thread routing.
   */
  handleNotification(method: string, params: unknown): boolean {
    if (method.startsWith(REALTIME_METHOD_PREFIX)) {
      const parsed = parseCodexRealtimeNotification(method, params)
      if (parsed) this.emit(parsed.threadId, parsed.event)
      return true
    }
    if (method.startsWith('account/') || method === 'serverRequest/resolved') {
      return false
    }
    if (!isRecord(params)) return false

    if (method === 'thread/started') {
      const startedId = isRecord(params.thread) ? nonEmptyString(params.thread.id) : null
      return startedId !== null && this.ephemeralThreads.has(startedId)
    }

    const threadId = nonEmptyString(params.threadId)
    if (!threadId || !this.ephemeralThreads.has(threadId)) return false

    if (method === 'turn/started' && this.blockedTurnThreads.has(threadId)) {
      const turnId = extractTurnId(params)
      if (turnId) {
        void this.rpc.request('turn/interrupt', { threadId, turnId }).catch((error: unknown) => {
          this.rpc.log?.(
            'warn',
            `Codex realtime failed to interrupt backing turn ${turnId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        })
      }
    }
    return true
  }

  /** Clears tracked threads and notifies remaining subscribers that the connection closed. */
  dispose(reason = 'Connection closed'): void {
    const pending = [...this.listeners.values()].map((set) => [...set])
    this.listeners.clear()
    this.ephemeralThreads.clear()
    this.blockedTurnThreads.clear()
    const event: CodexRealtimeEvent = { type: 'closed', reason }
    for (const subscribers of pending) {
      for (const listener of subscribers) {
        try {
          listener(event)
        } catch (error) {
          this.rpc.log?.(
            'warn',
            `Codex realtime listener failed during dispose: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }
    }
  }

  private emit(threadId: string, event: CodexRealtimeEvent): void {
    const subscribers = this.listeners.get(threadId)
    if (!subscribers || subscribers.size === 0) return
    for (const listener of [...subscribers]) {
      try {
        listener(event)
      } catch (error) {
        this.rpc.log?.(
          'warn',
          `Codex realtime listener failed on ${event.type}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
  }
}
