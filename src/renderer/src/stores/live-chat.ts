// Zustand store coordinating Global Live Realtime Conversation sessions and WebRTC audio.

import { create } from 'zustand'
import {
  LIVE_CHAT_NORMAL_CLOSE_REASONS,
  type LiveChatHostEvent,
  type LiveChatPoolStatus,
  type LiveChatProviderId,
  type LiveChatState,
  type LiveChatSwitchNotice,
  type LiveChatTranscriptEntry,
} from '@shared/live-chat'
import type { AgentId } from '@shared/thread'
import {
  LiveChatAudioError,
  LiveChatAudioTransport,
} from '@renderer/features/live-chat/audio-transport'
import { errorMessage, host, hostAt, sessionHost } from '@renderer/lib/host'
import { useSettingsStore } from './settings-store'

export type LiveChatErrorKind = 'disabled' | 'no-account' | 'mic-denied' | 'runtime'

const MAX_TRANSCRIPT_ENTRIES = 200
const LOCAL_USER_PREFIX = 'local-user-'

interface LiveChatStoreState {
  sessionId: string | null
  liveId: string | null
  state: LiveChatState
  accountId: AgentId | null
  accountLabel: string | null
  providerId: LiveChatProviderId | null
  muted: boolean
  expanded: boolean
  inputLevel: number
  outputLevel: number
  transcripts: LiveChatTranscriptEntry[]
  error: string | null
  errorKind: LiveChatErrorKind | null
  switchedFrom: LiveChatSwitchNotice | null
  poolStatus: LiveChatPoolStatus | null

  refreshPoolStatus(hostId?: string | null): Promise<LiveChatPoolStatus | null>
  start(sessionId: string, initialTopic?: string): Promise<void>
  stop(): Promise<void>
  dismissError(): void
  toggleMute(): void
  toggleExpanded(): void
  sendText(text: string): Promise<void>
  dispatchToAgent(prompt: string): Promise<boolean>
  switchAccount(reason?: string, excludeAccountIds?: AgentId[]): Promise<void>
  handleHostEvent(event: LiveChatHostEvent): void
  clearSession(sessionId: string): void
}

let activeTransport: LiveChatAudioTransport | null = null
let runToken = 0
let switchingInFlight = false

async function disposeActiveTransport(): Promise<void> {
  const current = activeTransport
  activeTransport = null
  if (current) {
    await current.dispose()
  }
}

function capTranscripts(entries: LiveChatTranscriptEntry[]): LiveChatTranscriptEntry[] {
  return entries.length > MAX_TRANSCRIPT_ENTRIES
    ? entries.slice(entries.length - MAX_TRANSCRIPT_ENTRIES)
    : entries
}

const IDLE_RESET = {
  sessionId: null as string | null,
  liveId: null as string | null,
  state: 'idle' as LiveChatState,
  accountId: null as AgentId | null,
  accountLabel: null as string | null,
  providerId: null as LiveChatProviderId | null,
  muted: false,
  expanded: false,
  inputLevel: 0,
  outputLevel: 0,
  transcripts: [] as LiveChatTranscriptEntry[],
  error: null as string | null,
  errorKind: null as LiveChatErrorKind | null,
  switchedFrom: null as LiveChatSwitchNotice | null,
}

export const useLiveChatStore = create<LiveChatStoreState>((set, get) => ({
  ...IDLE_RESET,
  poolStatus: null,

  async refreshPoolStatus(hostId) {
    try {
      const status =
        hostId !== undefined
          ? await hostAt(hostId, 'liveChat.status', undefined)
          : await host('liveChat.status', undefined)
      set({ poolStatus: status })
      return status
    } catch {
      return null
    }
  },

  async start(sessionId, initialTopic) {
    const token = ++runToken
    switchingInFlight = false
    const prev = get()

    // Stop any previous live chat bound to another session before starting a new one.
    if (prev.sessionId && prev.sessionId !== sessionId && prev.state !== 'idle') {
      void host('liveChat.stop', { sessionId: prev.sessionId }).catch(() => undefined)
    }

    await disposeActiveTransport()
    if (token !== runToken) return

    let status: LiveChatPoolStatus
    try {
      status = await host('liveChat.status', { sessionId })
    } catch (err) {
      if (token !== runToken) return
      set({
        ...IDLE_RESET,
        sessionId,
        state: 'error',
        error: errorMessage(err),
        errorKind: 'runtime',
      })
      return
    }

    if (token !== runToken) return
    set({ poolStatus: status })

    if (!status.enabled) {
      set({
        ...IDLE_RESET,
        sessionId,
        state: 'error',
        errorKind: 'disabled',
      })
      return
    }

    if (!status.available) {
      set({
        ...IDLE_RESET,
        sessionId,
        state: 'error',
        errorKind: 'no-account',
      })
      return
    }

    set({
      sessionId,
      liveId: null,
      state: 'connecting',
      accountId: null,
      accountLabel: null,
      providerId: null,
      muted: false,
      inputLevel: 0,
      outputLevel: 0,
      error: null,
      errorKind: null,
      switchedFrom: null,
      transcripts: prev.sessionId === sessionId ? prev.transcripts : [],
    })

    const transport = new LiveChatAudioTransport({
      onLevels: ({ input, output }) => {
        const cur = get()
        if (cur.sessionId !== sessionId || cur.state === 'idle' || cur.state === 'error') return
        if (
          Math.abs(cur.inputLevel - input) > 0.015 ||
          Math.abs(cur.outputLevel - output) > 0.015
        ) {
          set({ inputLevel: input, outputLevel: output })
        }
      },
      onConnectionLost: (reason) => {
        const cur = get()
        if (cur.sessionId !== sessionId || cur.state === 'idle' || cur.state === 'error') return
        const backups = (cur.poolStatus?.accounts ?? []).filter(
          (a) => a.eligible && a.enabled && a.agentId !== cur.accountId,
        )
        if (backups.length > 0 && cur.accountId) {
          void get().switchAccount(reason, [cur.accountId])
          return
        }
        void disposeActiveTransport()
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
        set({
          liveId: null,
          state: 'error',
          errorKind: 'runtime',
          error: reason,
          inputLevel: 0,
          outputLevel: 0,
        })
      },
    })
    activeTransport = transport
    let backendStarted = false

    try {
      const offerSdp = await transport.prepareWebRtcOffer(false)
      if (token !== runToken) {
        await disposeActiveTransport()
        return
      }

      const preferredVoice = useSettingsStore.getState().settings.general.liveChatVoice || undefined
      const result = await host('liveChat.start', {
        sessionId,
        offerSdp,
        ...(initialTopic ? { initialTopic } : {}),
        ...(preferredVoice ? { voice: preferredVoice } : {}),
      })
      backendStarted = true
      if (token !== runToken) {
        await disposeActiveTransport()
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
        return
      }

      if (result.transport === 'webrtc' && result.answerSdp) {
        await transport.applyWebRtcAnswer(result.answerSdp)
      }
      if (token !== runToken) {
        await disposeActiveTransport()
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
        return
      }

      set({
        sessionId,
        liveId: result.liveId,
        state: 'listening',
        accountId: result.accountId,
        accountLabel: result.accountLabel,
        providerId: result.providerId,
        switchedFrom: result.switchedFrom ?? null,
        error: null,
        errorKind: null,
      })

      void get().refreshPoolStatus(sessionHost(sessionId))
    } catch (err) {
      await disposeActiveTransport()
      if (backendStarted) {
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
      }
      if (token !== runToken) return
      if (err instanceof LiveChatAudioError && err.code === 'mic-denied') {
        set({
          state: 'error',
          errorKind: 'mic-denied',
          error: null,
          inputLevel: 0,
          outputLevel: 0,
        })
      } else {
        set({
          state: 'error',
          errorKind: 'runtime',
          error: errorMessage(err),
          inputLevel: 0,
          outputLevel: 0,
        })
      }
    }
  },

  async stop() {
    runToken++
    switchingInFlight = false
    const { sessionId, state, liveId } = get()
    set({ ...IDLE_RESET })
    await disposeActiveTransport()
    if (sessionId && (liveId || state !== 'idle')) {
      await host('liveChat.stop', { sessionId }).catch(() => undefined)
    }
  },

  dismissError() {
    if (get().state === 'error') {
      set({ ...IDLE_RESET })
    }
  },

  toggleMute() {
    const next = !get().muted
    set({ muted: next, ...(next ? { inputLevel: 0 } : {}) })
    activeTransport?.setMuted(next)
  },

  toggleExpanded() {
    set((s) => ({ expanded: !s.expanded }))
  },

  async sendText(rawText) {
    const text = rawText.trim()
    const { sessionId, state } = get()
    if (!text || !sessionId || state === 'idle' || state === 'error') return
    await host('liveChat.sendText', { sessionId, text })
    // Append an optimistic user entry unless the host already echoed an identical final utterance.
    set((s) => {
      if (s.sessionId !== sessionId) return s
      const now = Date.now()
      const duplicate = s.transcripts.some(
        (entry) =>
          entry.role === 'user' && entry.text.trim() === text && now - entry.timestamp < 2500,
      )
      if (duplicate) return s
      const nextEntry: LiveChatTranscriptEntry = {
        id: `${LOCAL_USER_PREFIX}${now}`,
        role: 'user',
        text,
        final: true,
        timestamp: now,
      }
      return { transcripts: capTranscripts([...s.transcripts, nextEntry]) }
    })
  },

  async dispatchToAgent(rawPrompt) {
    const prompt = rawPrompt.trim()
    const { sessionId, state } = get()
    if (!prompt || !sessionId || state === 'idle') return false
    const res = await host('liveChat.dispatch', { sessionId, prompt })
    if (!res.dispatched) {
      if (res.error) set({ error: res.error })
      return false
    }
    set((s) => {
      if (s.sessionId !== sessionId) return s
      const now = Date.now()
      const duplicate = s.transcripts.some(
        (entry) =>
          entry.role === 'system' &&
          entry.dispatched &&
          entry.text.trim() === prompt &&
          now - entry.timestamp < 2500,
      )
      if (duplicate) return s
      const entry: LiveChatTranscriptEntry = {
        id: `local-handoff-${now}`,
        role: 'system',
        text: prompt,
        final: true,
        dispatched: true,
        timestamp: now,
      }
      return { transcripts: capTranscripts([...s.transcripts, entry]) }
    })
    return true
  },

  async switchAccount(reason, excludeAccountIds) {
    if (switchingInFlight) return
    const { sessionId, accountId, state } = get()
    if (!sessionId || state === 'idle') return

    switchingInFlight = true
    const token = ++runToken
    const excludes =
      excludeAccountIds && excludeAccountIds.length > 0
        ? excludeAccountIds
        : accountId
          ? [accountId]
          : undefined

    set({ liveId: null, state: 'switching', error: null, errorKind: null })
    let backendSwitched = false

    try {
      if (!activeTransport) {
        activeTransport = new LiveChatAudioTransport({
          onLevels: ({ input, output }) => {
            const cur = get()
            if (cur.sessionId !== sessionId || cur.state === 'idle' || cur.state === 'error') return
            set({ inputLevel: input, outputLevel: output })
          },
        })
      }

      const offerSdp = await activeTransport.prepareWebRtcOffer(true)
      if (token !== runToken) return

      const result = await host('liveChat.switchAccount', {
        sessionId,
        offerSdp,
        ...(excludes ? { excludeAccountIds: excludes } : {}),
        ...(reason ? { reason } : {}),
      })
      backendSwitched = true
      if (token !== runToken) {
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
        return
      }

      if (result.transport === 'webrtc' && result.answerSdp) {
        await activeTransport.applyWebRtcAnswer(result.answerSdp)
      }
      if (token !== runToken) {
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
        return
      }

      set({
        liveId: result.liveId,
        state: 'listening',
        accountId: result.accountId,
        accountLabel: result.accountLabel,
        providerId: result.providerId,
        switchedFrom:
          result.switchedFrom ?? (accountId ? { accountId, reason: reason ?? 'switched' } : null),
        error: null,
        errorKind: null,
      })

      void get().refreshPoolStatus(sessionHost(sessionId))
    } catch (err) {
      await disposeActiveTransport()
      if (backendSwitched) {
        void host('liveChat.stop', { sessionId }).catch(() => undefined)
      }
      if (token !== runToken) return
      set({
        state: 'error',
        errorKind: 'runtime',
        error: errorMessage(err),
        inputLevel: 0,
        outputLevel: 0,
      })
    } finally {
      switchingInFlight = false
    }
  },

  handleHostEvent(event) {
    const cur = get()
    if (cur.sessionId !== event.sessionId) return
    if (cur.state === 'idle') return
    // While negotiating a new WebRTC peer connection (`liveId === null`), ignore stale host
    // events (especially `liveChat.closed` from an outgoing replaced call) so they never tear
    // down the in-flight peer connection before `applyWebRtcAnswer` runs.
    if (!cur.liveId || event.liveId !== cur.liveId) return

    switch (event.type) {
      case 'liveChat.state':
        set({
          liveId: event.liveId,
          state: event.state,
          accountId: event.accountId,
          accountLabel: event.accountLabel,
          ...(event.error !== undefined
            ? { error: event.error, errorKind: event.error ? 'runtime' : null }
            : {}),
          ...(event.switchedFrom !== undefined ? { switchedFrom: event.switchedFrom } : {}),
        })
        return

      case 'liveChat.transcript': {
        set((s) => {
          if (s.sessionId !== event.sessionId) return s
          const idx = s.transcripts.findIndex((item) => item.id === event.entryId)
          if (idx >= 0) {
            const next = [...s.transcripts]
            const existing = next[idx]!
            next[idx] = {
              ...existing,
              text: event.text !== undefined ? event.text : existing.text + (event.delta ?? ''),
              final: event.final,
              dispatched: event.dispatched ?? existing.dispatched,
            }
            return { transcripts: next }
          }

          const incomingText = event.text ?? event.delta ?? ''
          const last = s.transcripts.at(-1)
          if (
            event.role === 'user' &&
            last &&
            last.id.startsWith(LOCAL_USER_PREFIX) &&
            last.text.trim() === incomingText.trim()
          ) {
            const next = [...s.transcripts]
            next[next.length - 1] = {
              ...last,
              id: event.entryId,
              text: incomingText,
              final: event.final,
              dispatched: event.dispatched ?? last.dispatched,
            }
            return { transcripts: next }
          }

          const entry: LiveChatTranscriptEntry = {
            id: event.entryId,
            role: event.role,
            text: incomingText,
            final: event.final,
            dispatched: event.dispatched,
            timestamp: Date.now(),
          }
          return { transcripts: capTranscripts([...s.transcripts, entry]) }
        })
        return
      }

      case 'liveChat.handoff': {
        const entryId = `handoff-${event.handoffId}`
        set((s) => {
          if (s.sessionId !== event.sessionId) return s
          const existingIdx = s.transcripts.findIndex((item) => item.id === entryId)
          if (existingIdx >= 0) {
            const next = [...s.transcripts]
            next[existingIdx] = {
              ...next[existingIdx]!,
              text: event.prompt,
              dispatched: event.dispatched,
            }
            return { transcripts: next }
          }
          const last = s.transcripts.at(-1)
          if (
            last &&
            last.id.startsWith('local-handoff-') &&
            last.text.trim() === event.prompt.trim()
          ) {
            const next = [...s.transcripts]
            next[next.length - 1] = {
              ...last,
              id: entryId,
              dispatched: event.dispatched,
            }
            return { transcripts: next }
          }
          const entry: LiveChatTranscriptEntry = {
            id: entryId,
            role: 'system',
            text: event.prompt,
            final: true,
            dispatched: event.dispatched,
            timestamp: Date.now(),
          }
          return { transcripts: capTranscripts([...s.transcripts, entry]) }
        })
        return
      }

      case 'liveChat.failoverRequired':
        void get().switchAccount(event.reason, [event.failedAccountId])
        return

      case 'liveChat.closed':
        void disposeActiveTransport()
        if (event.reason && !LIVE_CHAT_NORMAL_CLOSE_REASONS.has(event.reason)) {
          set({
            liveId: null,
            state: 'error',
            errorKind: 'runtime',
            error: event.reason,
            inputLevel: 0,
            outputLevel: 0,
          })
        } else {
          set({ ...IDLE_RESET })
        }
        return

      case 'liveChat.audioDelta':
        return
    }
  },

  clearSession(sessionId) {
    if (get().sessionId === sessionId) {
      void get().stop()
    }
  },
}))
