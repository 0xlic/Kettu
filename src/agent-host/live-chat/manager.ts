// Global cross-agent Live Chat manager orchestrating single-active voice calls, context seeding,
// task dispatch/handoffs, coding-agent feedback, and automatic mid-call account failover.

import { randomUUID } from 'node:crypto'
import type { AgentStatus } from '@shared/agent-host'
import {
  isLiveChatEndIntent,
  type LiveChatHostEvent,
  type LiveChatPoolStatus,
  type LiveChatProviderId,
  type LiveChatStartParams,
  type LiveChatStartResult,
  type LiveChatState,
  type LiveChatSwitchAccountParams,
  type LiveChatSwitchNotice,
  type LiveChatVoiceOption,
} from '@shared/live-chat'
import { harnessOf, type AgentId } from '@shared/thread'
import { HostError } from '../errors'
import type { LiveChatAccountPool } from './account-pool'
import type {
  LiveChatErrorKind,
  LiveChatInitialItem,
  LiveChatProviderEvent,
  LiveChatProviderRegistry,
  LiveChatProviderSession,
} from './provider'

const MAX_INITIAL_ITEMS = 12
const MAX_INITIAL_ITEMS_CHARS = 10_000
const MAX_ROLLING_TRANSCRIPTS = 24
const MAX_TURN_SUMMARY_CHARS = 400
const MAX_NOTICE_SUMMARY_CHARS = 240
const DEFAULT_VOICE_END_AFTER_FAREWELL_MS = 800
const DEFAULT_VOICE_END_MAX_WAIT_MS = 2_200

export interface LiveChatSessionMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface LiveChatSessionContext {
  sessionId: string
  title: string
  cwd: string
  agentId: AgentId
  agentName: string
  recentMessages: LiveChatSessionMessage[]
}

export interface LiveChatManagerSettings {
  liveChat: boolean
  liveChatDisabledAgents: AgentId[]
  liveChatVoice: string
  agentOrder: AgentId[]
}

export interface LiveChatManagerDeps {
  getSettings(): LiveChatManagerSettings
  getSessionContext(
    sessionId: string,
  ): Promise<LiveChatSessionContext | null> | LiveChatSessionContext | null
  dispatchToSession(
    sessionId: string,
    prompt: string,
  ): Promise<{ dispatched: boolean; error?: string }>
  emit(event: LiveChatHostEvent): void
  log(level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>): void
  createId?: () => string
  voiceEndAfterFarewellMs?: number
  voiceEndMaxWaitMs?: number
}

interface ActiveLiveCall {
  sessionId: string
  liveId: string
  accountId: AgentId
  accountLabel: string
  providerId: LiveChatProviderId
  session: LiveChatProviderSession
  unsubscribe: () => void
  stopping: boolean
  endingByVoice: boolean
  endTimer: ReturnType<typeof setTimeout> | null
  state: LiveChatState
  voice?: string
  transcripts: LiveChatSessionMessage[]
  activeEntryIds: {
    user: string | null
    assistant: string | null
  }
}

interface PendingFailoverState {
  sessionId: string
  failedAccountIds: AgentId[]
  reason: string
  voice?: string
  transcripts: LiveChatSessionMessage[]
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`
}

function summarizeForVoice(raw: string, maxChars: number): string {
  const withoutFences = raw.replace(/```[\s\S]*?```/g, '[code omitted]')
  const collapsed = withoutFences.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return truncateText(collapsed, maxChars)
}

function buildLiveChatSystemPrompt(
  context: LiveChatSessionContext,
  continuingSwitch = false,
): string {
  const lines = [
    'You are the realtime voice collaborator inside Kettu.',
    `Active coding agent: ${context.agentName} (${context.agentId}).`,
    `Session title: ${context.title || 'Untitled session'}.`,
    `Project directory: ${context.cwd}.`,
    'Help the user clarify requirements, brainstorm approaches, and coordinate work with the active coding agent.',
    'Keep spoken responses concise and natural for voice; summarize instead of reading long code blocks or raw diffs aloud.',
    'When the user asks to perform concrete coding or workspace actions, hand off a clear actionable prompt to the coding agent.',
    'Do not hand off casual small talk or call-ending remarks (such as dismissing the assistant, saying goodbye, or asking to hang up/end the voice chat) to the coding agent; reply with a brief farewell only.',
    'Never auto-approve permissions or destructive operations by voice; always remind the user to review and approve them on screen.',
  ]
  if (continuingSwitch) {
    lines.push(
      'This call just switched seamlessly to another account. Continue the conversation naturally from the recent transcript without re-introducing yourself.',
    )
  }
  return lines.join('\n')
}

function buildInitialItems(
  messages: readonly LiveChatSessionMessage[],
  initialTopic?: string,
): LiveChatInitialItem[] {
  const combined: LiveChatInitialItem[] = []
  for (const msg of messages) {
    const text = msg.text.trim()
    if (!text) continue
    combined.push({ role: msg.role, text })
  }
  const topic = initialTopic?.trim()
  if (topic) {
    combined.push({ role: 'user', text: topic })
  }

  // Keep the most recent items within both item count and total character budgets.
  const sliced = combined.slice(-MAX_INITIAL_ITEMS)
  const kept: LiveChatInitialItem[] = []
  let remainingChars = MAX_INITIAL_ITEMS_CHARS

  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    if (remainingChars <= 0) break
    const item = sliced[i]
    const text =
      item.text.length <= remainingChars ? item.text : truncateText(item.text, remainingChars)
    if (!text) continue
    kept.push({ role: item.role, text })
    remainingChars -= text.length
  }

  kept.reverse()
  return kept
}

/** Coordinates global single-active live voice calls across all Kettu sessions and agents. */
export class LiveChatManager {
  private active: ActiveLiveCall | null = null
  private pendingFailover: PendingFailoverState | null = null
  private startEpoch = 0
  private readonly createId: () => string

  constructor(
    private readonly registry: LiveChatProviderRegistry,
    private readonly pool: LiveChatAccountPool,
    private readonly deps: LiveChatManagerDeps,
  ) {
    this.createId = deps.createId ?? (() => randomUUID())
  }

  isActiveFor(sessionId: string): boolean {
    return this.active !== null && !this.active.stopping && this.active.sessionId === sessionId
  }

  status(): LiveChatPoolStatus {
    const settings = this.deps.getSettings()
    return this.pool.listPool({
      enabled: settings.liveChat,
      disabledAgents: settings.liveChatDisabledAgents,
      agentOrder: settings.agentOrder,
      activeAccountId: this.active?.accountId ?? null,
      activeSessionId: this.active?.sessionId ?? null,
    })
  }

  async voices(params?: {
    agentId?: AgentId
  }): Promise<{ voices: LiveChatVoiceOption[]; selected: string | null }> {
    const settings = this.deps.getSettings()
    const pool = this.pool.listPool({
      enabled: true,
      disabledAgents: settings.liveChatDisabledAgents,
      agentOrder: settings.agentOrder,
    })

    let targetAgentId: AgentId | null = params?.agentId ?? null
    let provider = targetAgentId
      ? (() => {
          const listed = pool.accounts.find((a) => a.agentId === targetAgentId)
          return listed
            ? this.registry.get(listed.providerId)
            : this.registry.byHarness(harnessOf(targetAgentId))
        })()
      : undefined

    if (!targetAgentId) {
      const candidates = this.pool.selectCandidates({
        disabledAgents: settings.liveChatDisabledAgents,
        agentOrder: settings.agentOrder,
      })
      const picked = candidates[0] ?? pool.accounts[0]
      if (picked) {
        targetAgentId = picked.agentId
        provider = this.registry.get(picked.providerId)
      }
    }

    if (!targetAgentId || !provider) {
      return { voices: [], selected: settings.liveChatVoice.trim() || null }
    }

    const result = await provider.listVoices(targetAgentId)
    const configuredVoice = settings.liveChatVoice.trim()
    return {
      voices: result.voices,
      selected: configuredVoice || result.selected,
    }
  }

  async start(params: LiveChatStartParams): Promise<LiveChatStartResult> {
    const settings = this.deps.getSettings()
    if (!settings.liveChat) {
      throw new HostError('restricted', 'Live chat is disabled in Settings.')
    }

    const context = await this.deps.getSessionContext(params.sessionId)
    if (!context) {
      throw new HostError('not_found', `Session "${params.sessionId}" not found.`)
    }

    const epoch = ++this.startEpoch

    // Enforce single active global live call so microphone and audio never conflict.
    // Replacing a call on the same session suppresses liveChat.closed so the renderer's
    // in-flight connecting transport is never torn down by the outgoing call's close event.
    if (this.active) {
      await this.stopActive('replaced', this.active.sessionId !== params.sessionId)
    }
    this.pendingFailover = null
    if (epoch !== this.startEpoch) {
      throw new HostError('conflict', 'Live chat start was cancelled.')
    }

    const voice = params.voice?.trim() || settings.liveChatVoice.trim() || undefined
    const systemPrompt = buildLiveChatSystemPrompt(context, false)
    const initialItems = buildInitialItems(context.recentMessages, params.initialTopic)

    this.deps.log('info', 'Starting live chat session', {
      sessionId: params.sessionId,
      agentId: context.agentId,
    })

    const acquired = await this.pool.acquireAndStart({
      disabledAgents: settings.liveChatDisabledAgents,
      agentOrder: settings.agentOrder,
      preferredAccountId: params.preferredAccountId,
      cwd: context.cwd,
      voice,
      systemPrompt,
      initialItems,
      offerSdp: params.offerSdp,
    })

    if (epoch !== this.startEpoch) {
      await acquired.session.stop().catch(() => {})
      throw new HostError('conflict', 'Live chat start was cancelled.')
    }

    return this.installActiveCall(
      params.sessionId,
      acquired.session,
      acquired.account.label,
      voice,
      [],
      acquired.switchedFrom,
    )
  }

  async stop(params: { sessionId: string }): Promise<{ stopped: boolean }> {
    this.startEpoch += 1
    if (this.pendingFailover?.sessionId === params.sessionId) {
      this.pendingFailover = null
    }
    if (!this.active || this.active.sessionId !== params.sessionId) {
      return { stopped: false }
    }
    await this.stopActive('user_stopped')
    return { stopped: true }
  }

  async switchAccount(params: LiveChatSwitchAccountParams): Promise<LiveChatStartResult> {
    const settings = this.deps.getSettings()
    if (!settings.liveChat) {
      throw new HostError('restricted', 'Live chat is disabled in Settings.')
    }

    const context = await this.deps.getSessionContext(params.sessionId)
    if (!context) {
      throw new HostError('not_found', `Session "${params.sessionId}" not found.`)
    }

    const epoch = ++this.startEpoch
    const exclude = new Set<AgentId>(params.excludeAccountIds ?? [])
    let carriedTranscripts: LiveChatSessionMessage[] = []
    let carriedVoice: string | undefined
    let priorAccountId: AgentId | null = null
    let priorReason = params.reason?.trim() || 'Account switched'

    if (this.active && this.active.sessionId === params.sessionId) {
      exclude.add(this.active.accountId)
      priorAccountId = this.active.accountId
      carriedTranscripts = [...this.active.transcripts]
      carriedVoice = this.active.voice
      await this.stopActive('account_switch', false)
    } else if (this.active) {
      await this.stopActive('replaced')
    }
    if (epoch !== this.startEpoch) {
      throw new HostError('conflict', 'Live chat account switch was cancelled.')
    }

    if (this.pendingFailover && this.pendingFailover.sessionId === params.sessionId) {
      for (const id of this.pendingFailover.failedAccountIds) exclude.add(id)
      if (!priorAccountId && this.pendingFailover.failedAccountIds.length > 0) {
        priorAccountId = this.pendingFailover.failedAccountIds[0]
      }
      if (!params.reason && this.pendingFailover.reason) {
        priorReason = this.pendingFailover.reason
      }
      if (carriedTranscripts.length === 0) {
        carriedTranscripts = [...this.pendingFailover.transcripts]
      }
      if (!carriedVoice) {
        carriedVoice = this.pendingFailover.voice
      }
      this.pendingFailover = null
    }

    const voice = carriedVoice || settings.liveChatVoice.trim() || undefined
    const systemPrompt = buildLiveChatSystemPrompt(context, true)
    const combinedMessages: LiveChatSessionMessage[] = [
      ...context.recentMessages,
      ...carriedTranscripts,
    ]
    const initialItems = buildInitialItems(combinedMessages)

    const acquired = await this.pool.acquireAndStart({
      disabledAgents: settings.liveChatDisabledAgents,
      agentOrder: settings.agentOrder,
      excludeAccountIds: [...exclude],
      cwd: context.cwd,
      voice,
      systemPrompt,
      initialItems,
      offerSdp: params.offerSdp,
    })

    if (epoch !== this.startEpoch) {
      await acquired.session.stop().catch(() => {})
      throw new HostError('conflict', 'Live chat account switch was cancelled.')
    }

    const switchedFrom: LiveChatSwitchNotice | null =
      acquired.switchedFrom ??
      (priorAccountId ? { accountId: priorAccountId, reason: priorReason } : null)

    return this.installActiveCall(
      params.sessionId,
      acquired.session,
      acquired.account.label,
      voice,
      carriedTranscripts,
      switchedFrom,
    )
  }

  async sendText(params: { sessionId: string; text: string }): Promise<{ ok: boolean }> {
    const active = this.active
    if (!active || active.stopping || active.sessionId !== params.sessionId) {
      throw new HostError('unavailable', 'No active live chat for this session.')
    }
    const text = params.text.trim()
    if (!text) return { ok: false }

    await active.session.sendText('user', text)
    this.recordTranscript(active, 'user', text)
    this.deps.emit({
      type: 'liveChat.transcript',
      sessionId: active.sessionId,
      liveId: active.liveId,
      entryId: this.createId(),
      role: 'user',
      text,
      final: true,
    })
    return { ok: true }
  }

  async sendAudio(params: {
    sessionId: string
    pcm16Base64: string
    sampleRate: number
  }): Promise<{ ok: boolean }> {
    const active = this.active
    if (!active || active.stopping || active.sessionId !== params.sessionId) {
      throw new HostError('unavailable', 'No active live chat for this session.')
    }
    if (!active.session.sendAudio) return { ok: false }
    await active.session.sendAudio(params.pcm16Base64, params.sampleRate)
    return { ok: true }
  }

  async dispatch(params: {
    sessionId: string
    prompt: string
  }): Promise<{ dispatched: boolean; error?: string }> {
    const prompt = params.prompt.trim()
    if (!prompt) return { dispatched: false, error: 'Prompt is empty' }

    const result = await this.deps.dispatchToSession(params.sessionId, prompt)
    const active = this.active
    if (active && !active.stopping && active.sessionId === params.sessionId) {
      if (result.dispatched) {
        this.deps.emit({
          type: 'liveChat.transcript',
          sessionId: active.sessionId,
          liveId: active.liveId,
          entryId: this.createId(),
          role: 'system',
          text: prompt,
          final: true,
          dispatched: true,
        })
        this.sendDeveloperNote(
          active,
          `Task dispatched to the active coding agent: ${truncateText(prompt, MAX_NOTICE_SUMMARY_CHARS)}`,
        )
      } else if (result.error) {
        this.sendDeveloperNote(
          active,
          `Failed to dispatch task to the active coding agent: ${truncateText(result.error, MAX_NOTICE_SUMMARY_CHARS)}`,
        )
      }
    }
    return result
  }

  /** Feeds a concise summary of a completed coding-agent turn back into the active voice call. */
  notifySessionTurnCompleted(sessionId: string, summary: string): void {
    const active = this.active
    if (!active || active.stopping || active.sessionId !== sessionId) return
    const concise =
      summarizeForVoice(summary, MAX_TURN_SUMMARY_CHARS) || 'The coding agent finished its turn.'
    this.sendDeveloperNote(active, `Coding agent finished its turn: ${concise}`)
    this.speakSafely(active, concise)
  }

  /** Notifies the active voice call that an approval is waiting on screen (never voice-approved). */
  notifySessionApprovalNeeded(sessionId: string, summary: string): void {
    const active = this.active
    if (!active || active.stopping || active.sessionId !== sessionId) return
    const concise =
      summarizeForVoice(summary, MAX_NOTICE_SUMMARY_CHARS) || 'An action needs approval.'
    this.sendDeveloperNote(
      active,
      `Approval required on screen: ${concise}. Remind the user to review and approve it directly on screen; never approve via voice.`,
    )
    this.speakSafely(
      active,
      `The coding agent needs your approval on screen: ${concise}. Please review and approve it in the window.`,
    )
  }

  /** Briefly informs the active voice call that the bound coding agent hit an error. */
  notifySessionError(sessionId: string, message: string): void {
    const active = this.active
    if (!active || active.stopping || active.sessionId !== sessionId) return
    const concise =
      summarizeForVoice(message, MAX_NOTICE_SUMMARY_CHARS) || 'An unexpected error occurred.'
    this.sendDeveloperNote(active, `Coding agent encountered an error: ${concise}`)
    this.speakSafely(active, `The coding agent ran into an error: ${concise}`)
  }

  /** Stops the active live call if its bound Kettu session is removed or ended. */
  notifySessionRemoved(sessionId: string): void {
    this.startEpoch += 1
    if (this.pendingFailover?.sessionId === sessionId) {
      this.pendingFailover = null
    }
    if (this.active && this.active.sessionId === sessionId) {
      void this.stopActive('session_removed')
    }
  }

  /** Clears stale cooldowns when an account signs back in or its plan limits recover. */
  notifyAgentStatusChanged(agentId: AgentId, status: AgentStatus): void {
    const cooldown = this.pool.getCooldown(agentId)
    if (!cooldown) return
    const healthySubscription =
      status.signIn === 'signed-in' &&
      status.credentialExpired !== true &&
      status.account?.kind === 'account' &&
      status.officialDisabled !== true &&
      status.disabled !== true

    if (!healthySubscription) return

    if (cooldown.kind === 'auth-expired') {
      this.pool.clearCooldown(agentId)
      return
    }
    if (
      cooldown.kind === 'rate-limit' &&
      status.limits.length > 0 &&
      status.limits.every((limit) => limit.state !== 'reached' || limit.extraUsage === true)
    ) {
      this.pool.clearCooldown(agentId)
    }
  }

  /** Shuts down any active live chat call cleanly during host shutdown. */
  dispose(): void {
    this.startEpoch += 1
    this.pendingFailover = null
    if (this.active) {
      void this.stopActive('host_shutdown')
    }
  }

  private installActiveCall(
    sessionId: string,
    session: LiveChatProviderSession,
    accountLabel: string,
    voice: string | undefined,
    carriedTranscripts: LiveChatSessionMessage[],
    switchedFrom: LiveChatSwitchNotice | null,
  ): LiveChatStartResult {
    const active: ActiveLiveCall = {
      sessionId,
      liveId: session.liveId,
      accountId: session.accountId,
      accountLabel,
      providerId: session.providerId,
      session,
      unsubscribe: () => {},
      stopping: false,
      endingByVoice: false,
      endTimer: null,
      state: 'listening',
      voice,
      transcripts: carriedTranscripts.slice(-MAX_ROLLING_TRANSCRIPTS),
      activeEntryIds: { user: null, assistant: null },
    }
    active.unsubscribe = session.onEvent((event) => {
      this.handleProviderEvent(active, event)
    })
    this.active = active

    this.deps.log('info', 'Live chat session active', {
      sessionId: active.sessionId,
      liveId: active.liveId,
      accountId: active.accountId,
    })

    this.deps.emit({
      type: 'liveChat.state',
      sessionId: active.sessionId,
      liveId: active.liveId,
      state: 'listening',
      accountId: active.accountId,
      accountLabel: active.accountLabel,
      error: null,
      switchedFrom,
    })

    return {
      liveId: session.liveId,
      transport: session.transport,
      ...(session.answerSdp ? { answerSdp: session.answerSdp } : {}),
      accountId: session.accountId,
      accountLabel,
      providerId: session.providerId,
      switchedFrom,
    }
  }

  private async stopActive(reason: string, emitClosed = true): Promise<void> {
    const active = this.active
    if (!active || active.stopping) return
    active.stopping = true
    if (active.endTimer !== null) {
      clearTimeout(active.endTimer)
      active.endTimer = null
    }
    this.active = null
    active.unsubscribe()
    await active.session.stop().catch((error: unknown) => {
      this.deps.log('warn', 'Failed to stop live chat provider session cleanly', {
        sessionId: active.sessionId,
        liveId: active.liveId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
    if (emitClosed) {
      this.deps.emit({
        type: 'liveChat.closed',
        sessionId: active.sessionId,
        liveId: active.liveId,
        reason,
      })
    }
  }

  private handleProviderEvent(active: ActiveLiveCall, event: LiveChatProviderEvent): void {
    if (this.active !== active || active.stopping) return

    switch (event.type) {
      case 'speech_started':
        this.setCallState(active, 'listening')
        return
      case 'response_cancelled':
        active.activeEntryIds.assistant = null
        this.setCallState(active, 'listening')
        return
      case 'transcript_delta': {
        if (event.role === 'assistant' && active.state !== 'speaking') {
          this.setCallState(active, 'speaking')
        }
        const entryId =
          active.activeEntryIds[event.role] ?? (active.activeEntryIds[event.role] = this.createId())
        this.deps.emit({
          type: 'liveChat.transcript',
          sessionId: active.sessionId,
          liveId: active.liveId,
          entryId,
          role: event.role,
          delta: event.delta,
          final: false,
        })
        return
      }
      case 'transcript_done': {
        const entryId = active.activeEntryIds[event.role] ?? this.createId()
        active.activeEntryIds[event.role] = null
        this.recordTranscript(active, event.role, event.text)
        this.deps.emit({
          type: 'liveChat.transcript',
          sessionId: active.sessionId,
          liveId: active.liveId,
          entryId,
          role: event.role,
          text: event.text,
          final: true,
        })
        if (event.role === 'user' && isLiveChatEndIntent(event.text)) {
          this.scheduleVoiceEnd(
            active,
            this.deps.voiceEndMaxWaitMs ?? DEFAULT_VOICE_END_MAX_WAIT_MS,
          )
        } else if (event.role === 'assistant') {
          if (active.state === 'speaking') {
            this.setCallState(active, 'listening')
          }
          if (active.endingByVoice) {
            this.scheduleVoiceEnd(
              active,
              this.deps.voiceEndAfterFarewellMs ?? DEFAULT_VOICE_END_AFTER_FAREWELL_MS,
            )
          }
        }
        return
      }
      case 'audio_delta':
        if (active.state !== 'speaking') {
          this.setCallState(active, 'speaking')
        }
        this.deps.emit({
          type: 'liveChat.audioDelta',
          sessionId: active.sessionId,
          liveId: active.liveId,
          pcm16Base64: event.pcm16Base64,
          sampleRate: event.sampleRate,
        })
        return
      case 'handoff_request':
        void this.handleHandoffRequest(active, event.handoffId, event.prompt)
        return
      case 'error':
        void this.handleMidCallFailure(active, event.kind, event.message)
        return
      case 'closed':
        void this.handleMidCallFailure(
          active,
          'transient',
          event.reason || 'Live chat connection closed unexpectedly',
        )
        return
    }
  }

  private scheduleVoiceEnd(active: ActiveLiveCall, delayMs: number): void {
    if (this.active !== active || active.stopping) return
    if (!active.endingByVoice) {
      active.endingByVoice = true
      this.deps.log('info', 'Voice end intent detected; closing live chat after farewell', {
        sessionId: active.sessionId,
        liveId: active.liveId,
      })
    }
    if (active.endTimer !== null) {
      clearTimeout(active.endTimer)
      active.endTimer = null
    }
    const wait = Math.max(0, delayMs)
    active.endTimer = setTimeout(() => {
      active.endTimer = null
      if (this.active !== active || active.stopping) return
      void this.stopActive('voice_ended')
    }, wait)
  }

  private async handleHandoffRequest(
    active: ActiveLiveCall,
    handoffId: string,
    prompt: string,
  ): Promise<void> {
    const trimmed = prompt.trim()
    if (!trimmed) return
    if (active.endingByVoice || isLiveChatEndIntent(trimmed)) {
      this.scheduleVoiceEnd(
        active,
        this.deps.voiceEndAfterFarewellMs ?? DEFAULT_VOICE_END_AFTER_FAREWELL_MS,
      )
      return
    }
    let result: { dispatched: boolean; error?: string }
    try {
      result = await this.deps.dispatchToSession(active.sessionId, trimmed)
    } catch (error) {
      result = {
        dispatched: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }

    this.deps.emit({
      type: 'liveChat.handoff',
      sessionId: active.sessionId,
      liveId: active.liveId,
      handoffId,
      prompt: trimmed,
      dispatched: result.dispatched,
    })

    if (this.active !== active || active.stopping) return

    if (result.dispatched) {
      this.deps.emit({
        type: 'liveChat.transcript',
        sessionId: active.sessionId,
        liveId: active.liveId,
        entryId: this.createId(),
        role: 'system',
        text: trimmed,
        final: true,
        dispatched: true,
      })
      this.sendDeveloperNote(
        active,
        `Handoff "${handoffId}" dispatched to the active coding agent: ${truncateText(trimmed, MAX_NOTICE_SUMMARY_CHARS)}`,
      )
    } else {
      this.sendDeveloperNote(
        active,
        `Handoff "${handoffId}" could not be dispatched: ${truncateText(result.error || 'Unknown error', MAX_NOTICE_SUMMARY_CHARS)}`,
      )
    }
  }

  private async handleMidCallFailure(
    active: ActiveLiveCall,
    kind: LiveChatErrorKind,
    message: string,
  ): Promise<void> {
    if (this.active !== active || active.stopping) return
    active.stopping = true
    this.active = null
    active.unsubscribe()
    await active.session.stop().catch(() => {})

    this.pool.markFailed(active.accountId, { kind, message })

    const settings = this.deps.getSettings()
    const alternatives = settings.liveChat
      ? this.pool.selectCandidates({
          disabledAgents: settings.liveChatDisabledAgents,
          agentOrder: settings.agentOrder,
          excludeAccountIds: [active.accountId],
        })
      : []

    if (alternatives.length > 0) {
      this.pendingFailover = {
        sessionId: active.sessionId,
        failedAccountIds: [active.accountId],
        reason: message,
        voice: active.voice,
        transcripts: [...active.transcripts],
      }
      this.deps.emit({
        type: 'liveChat.state',
        sessionId: active.sessionId,
        liveId: active.liveId,
        state: 'switching',
        accountId: active.accountId,
        accountLabel: active.accountLabel,
        error: message,
      })
      this.deps.emit({
        type: 'liveChat.failoverRequired',
        sessionId: active.sessionId,
        liveId: active.liveId,
        failedAccountId: active.accountId,
        reason: message,
      })
      return
    }

    this.pendingFailover = null
    this.deps.emit({
      type: 'liveChat.state',
      sessionId: active.sessionId,
      liveId: active.liveId,
      state: 'error',
      accountId: active.accountId,
      accountLabel: active.accountLabel,
      error: message,
    })
    this.deps.emit({
      type: 'liveChat.closed',
      sessionId: active.sessionId,
      liveId: active.liveId,
      reason: message,
    })
  }

  private setCallState(active: ActiveLiveCall, state: LiveChatState): void {
    if (active.state === state) return
    active.state = state
    this.deps.emit({
      type: 'liveChat.state',
      sessionId: active.sessionId,
      liveId: active.liveId,
      state,
      accountId: active.accountId,
      accountLabel: active.accountLabel,
      error: null,
    })
  }

  private recordTranscript(active: ActiveLiveCall, role: 'user' | 'assistant', text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    active.transcripts.push({ role, text: trimmed })
    if (active.transcripts.length > MAX_ROLLING_TRANSCRIPTS) {
      active.transcripts.splice(0, active.transcripts.length - MAX_ROLLING_TRANSCRIPTS)
    }
  }

  private sendDeveloperNote(active: ActiveLiveCall, text: string): void {
    void active.session.sendText('developer', text).catch((error: unknown) => {
      this.deps.log('warn', 'Failed to send developer update to live chat session', {
        sessionId: active.sessionId,
        liveId: active.liveId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  private speakSafely(active: ActiveLiveCall, text: string): void {
    void active.session.speak(text).catch((error: unknown) => {
      this.deps.log('warn', 'Failed to speak coding-agent update in live chat session', {
        sessionId: active.sessionId,
        liveId: active.liveId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }
}
