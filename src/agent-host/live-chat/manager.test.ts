import { describe, expect, it } from 'vitest'
import type { LiveChatAccountInfo, LiveChatHostEvent } from '@shared/live-chat'
import type { AgentId } from '@shared/thread'
import { createValidators } from '../validate'
import { LiveChatAccountPool } from './account-pool'
import { LiveChatManager, type LiveChatSessionContext } from './manager'
import {
  LiveChatProviderRegistry,
  type LiveChatProvider,
  type LiveChatProviderEvent,
  type LiveChatProviderSession,
  type LiveChatProviderStartOptions,
} from './provider'

interface ControlledSession {
  session: LiveChatProviderSession
  startOptions: LiveChatProviderStartOptions
  sentText: Array<{ role: 'user' | 'developer' | 'assistant'; text: string }>
  spoken: string[]
  stopped: boolean
  emit(event: LiveChatProviderEvent): void
}

function createFakeProvider(accounts: LiveChatAccountInfo[]): {
  provider: LiveChatProvider
  sessions: ControlledSession[]
} {
  const sessions: ControlledSession[] = []
  let seq = 0

  const provider: LiveChatProvider = {
    id: 'codex-chatgpt',
    harness: 'codex',
    transport: 'webrtc',
    listAccounts: (disabled) =>
      accounts.map((account) =>
        disabled.includes(account.agentId)
          ? { ...account, enabled: false, eligible: false, reason: 'disabled' }
          : account,
      ),
    async listVoices() {
      return {
        voices: [{ id: 'breeze', name: 'Breeze' }],
        selected: 'breeze',
      }
    },
    async startSession(options) {
      seq += 1
      const listeners = new Set<(event: LiveChatProviderEvent) => void>()
      const sentText: Array<{ role: 'user' | 'developer' | 'assistant'; text: string }> = []
      const spoken: string[] = []
      const controlled: ControlledSession = {
        startOptions: options,
        sentText,
        spoken,
        stopped: false,
        emit(event) {
          for (const listener of [...listeners]) listener(event)
        },
        session: {
          liveId: `live-${seq}`,
          providerId: 'codex-chatgpt',
          accountId: options.accountId,
          transport: 'webrtc',
          answerSdp: `v=0\r\nanswer-${seq}`,
          async sendText(role, text) {
            sentText.push({ role, text })
          },
          async speak(text) {
            spoken.push(text)
          },
          async sendAudio() {},
          async stop() {
            controlled.stopped = true
            listeners.clear()
          },
          onEvent(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        },
      }
      sessions.push(controlled)
      return controlled.session
    },
  }

  return { provider, sessions }
}

function makeAccount(agentId: AgentId, label: string, remainingPercent = 80): LiveChatAccountInfo {
  return {
    agentId,
    providerId: 'codex-chatgpt',
    label,
    email: `${agentId}@example.com`,
    enabled: true,
    eligible: true,
    remainingPercent,
    cooldownUntil: null,
  }
}

describe('LiveChatManager', () => {
  it('starts live chat on a non-Codex session using the Codex pool, seeds context & topic, and enforces single active call', async () => {
    const { provider, sessions } = createFakeProvider([makeAccount('codex', 'Codex Main')])
    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)
    const events: LiveChatHostEvent[] = []
    const contexts: Record<string, LiveChatSessionContext> = {
      'sess-claude': {
        sessionId: 'sess-claude',
        title: 'API Redesign',
        cwd: '/work/api',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        recentMessages: [
          { role: 'user', text: 'Let us inspect endpoints' },
          { role: 'assistant', text: 'I found 4 REST endpoints.' },
        ],
      },
      'sess-agy': {
        sessionId: 'sess-agy',
        title: 'UI Polish',
        cwd: '/work/ui',
        agentId: 'antigravity',
        agentName: 'Antigravity',
        recentMessages: [],
      },
    }

    const manager = new LiveChatManager(registry, pool, {
      getSettings: () => ({
        liveChat: true,
        liveChatDisabledAgents: [],
        liveChatVoice: 'sol',
        agentOrder: ['codex'],
      }),
      getSessionContext: (id) => contexts[id] ?? null,
      dispatchToSession: async () => ({ dispatched: true }),
      emit: (event) => events.push(event),
      log: () => {},
    })

    const started = await manager.start({
      sessionId: 'sess-claude',
      offerSdp: 'v=0\r\noffer-1',
      initialTopic: 'Focus on pagination design',
    })

    expect(started).toMatchObject({
      liveId: 'live-1',
      accountId: 'codex',
      accountLabel: 'Codex Main',
      transport: 'webrtc',
      answerSdp: 'v=0\r\nanswer-1',
    })
    expect(sessions[0]?.startOptions.voice).toBe('sol')
    expect(sessions[0]?.startOptions.systemPrompt).toContain('Claude Code')
    expect(sessions[0]?.startOptions.systemPrompt).toContain('API Redesign')
    expect(sessions[0]?.startOptions.initialItems).toEqual([
      { role: 'user', text: 'Let us inspect endpoints' },
      { role: 'assistant', text: 'I found 4 REST endpoints.' },
      { role: 'user', text: 'Focus on pagination design' },
    ])

    // Starting on a second session automatically stops the first call.
    const second = await manager.start({
      sessionId: 'sess-agy',
      offerSdp: 'v=0\r\noffer-2',
    })
    expect(second.liveId).toBe('live-2')
    expect(sessions[0]?.stopped).toBe(true)
    expect(events).toContainEqual({
      type: 'liveChat.closed',
      sessionId: 'sess-claude',
      liveId: 'live-1',
      reason: 'replaced',
    })
  })

  it('routes handoff_request and explicit dispatch into the bound session and feeds back coding-agent updates', async () => {
    const { provider, sessions } = createFakeProvider([makeAccount('codex', 'Codex Main')])
    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)
    const events: LiveChatHostEvent[] = []
    const dispatched: Array<{ sessionId: string; prompt: string }> = []

    const manager = new LiveChatManager(registry, pool, {
      getSettings: () => ({
        liveChat: true,
        liveChatDisabledAgents: [],
        liveChatVoice: '',
        agentOrder: ['codex'],
      }),
      getSessionContext: (id) => ({
        sessionId: id,
        title: 'Backend',
        cwd: '/work/backend',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        recentMessages: [],
      }),
      dispatchToSession: async (sessionId, prompt) => {
        dispatched.push({ sessionId, prompt })
        return { dispatched: true }
      },
      emit: (event) => events.push(event),
      log: () => {},
    })

    await manager.start({ sessionId: 'sess-1', offerSdp: 'v=0\r\noffer' })
    const call = sessions[0]!

    // Provider handoff_request automatically dispatches to the coding agent.
    call.emit({
      type: 'handoff_request',
      handoffId: 'ho_42',
      prompt: 'Add unit tests for token refresh',
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(dispatched).toEqual([
      { sessionId: 'sess-1', prompt: 'Add unit tests for token refresh' },
    ])
    expect(events).toContainEqual({
      type: 'liveChat.handoff',
      sessionId: 'sess-1',
      liveId: 'live-1',
      handoffId: 'ho_42',
      prompt: 'Add unit tests for token refresh',
      dispatched: true,
    })
    expect(call.sentText.some((m) => m.role === 'developer' && m.text.includes('ho_42'))).toBe(true)

    // Explicit dispatch RPC also routes to the session and emits a dispatched transcript entry.
    const manual = await manager.dispatch({
      sessionId: 'sess-1',
      prompt: 'Run the auth test suite',
    })
    expect(manual).toEqual({ dispatched: true })
    expect(dispatched[1]).toEqual({ sessionId: 'sess-1', prompt: 'Run the auth test suite' })

    // Turn completion & approval feedback loop back into the voice session.
    manager.notifySessionTurnCompleted(
      'sess-1',
      'Updated auth tests.\n```ts\nexpect(true).toBe(true)\n```\nAll 12 tests pass.',
    )
    expect(call.spoken[0]).toContain('[code omitted]')
    expect(call.spoken[0]).toContain('All 12 tests pass.')

    manager.notifySessionApprovalNeeded('sess-1', 'Run rm -rf build/')
    expect(call.sentText.at(-1)?.text).toContain('never approve via voice')
    expect(call.spoken.at(-1)).toContain('approval on screen')
  })

  it('triggers failoverRequired on mid-call error and preserves rolling transcripts across switchAccount', async () => {
    const { provider, sessions } = createFakeProvider([
      makeAccount('codex', 'Codex Primary', 80),
      makeAccount('codex~backup' as AgentId, 'Codex Backup', 80),
    ])
    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)
    const events: LiveChatHostEvent[] = []

    const manager = new LiveChatManager(registry, pool, {
      getSettings: () => ({
        liveChat: true,
        liveChatDisabledAgents: [],
        liveChatVoice: 'breeze',
        agentOrder: ['codex', 'codex~backup' as AgentId],
      }),
      getSessionContext: (id) => ({
        sessionId: id,
        title: 'Realtime Chat',
        cwd: '/work/app',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        recentMessages: [{ role: 'user', text: 'Initial session question' }],
      }),
      dispatchToSession: async () => ({ dispatched: true }),
      emit: (event) => events.push(event),
      log: () => {},
    })

    await manager.start({ sessionId: 'sess-1', offerSdp: 'v=0\r\noffer-1' })
    const firstCall = sessions[0]!

    firstCall.emit({ type: 'transcript_done', role: 'user', text: 'Let us design the schema' })
    firstCall.emit({
      type: 'transcript_done',
      role: 'assistant',
      text: 'We can start with a normalized users table.',
    })

    // Mid-call quota failure triggers failoverRequired because codex~backup is available.
    firstCall.emit({
      type: 'error',
      message: '429 usage limit reached',
      kind: 'rate-limit',
      retryable: true,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(firstCall.stopped).toBe(true)
    expect(events).toContainEqual({
      type: 'liveChat.failoverRequired',
      sessionId: 'sess-1',
      liveId: 'live-1',
      failedAccountId: 'codex',
      reason: '429 usage limit reached',
    })

    // Renderer calls switchAccount with a fresh WebRTC offer; transcripts carry over.
    const switched = await manager.switchAccount({
      sessionId: 'sess-1',
      offerSdp: 'v=0\r\noffer-2',
    })

    expect(switched.accountId).toBe('codex~backup')
    expect(switched.switchedFrom).toEqual({
      accountId: 'codex',
      reason: '429 usage limit reached',
    })
    expect(sessions[1]?.startOptions.initialItems).toEqual([
      { role: 'user', text: 'Initial session question' },
      { role: 'user', text: 'Let us design the schema' },
      { role: 'assistant', text: 'We can start with a normalized users table.' },
    ])
  })

  it('validates all liveChat.* RPC params strictly', () => {
    const validators = createValidators('darwin')
    expect(validators['liveChat.status'](undefined)).toBeUndefined()
    expect(validators['liveChat.status']({ sessionId: 's1', extra: true })).toEqual({
      sessionId: 's1',
    })
    expect(validators['liveChat.voices']({ agentId: 'codex' })).toEqual({ agentId: 'codex' })
    expect(
      validators['liveChat.start']({
        sessionId: 's1',
        offerSdp: 'v=0',
        initialTopic: 'Topic',
        preferredAccountId: 'codex',
        voice: 'breeze',
        ignored: 123,
      }),
    ).toEqual({
      sessionId: 's1',
      offerSdp: 'v=0',
      initialTopic: 'Topic',
      preferredAccountId: 'codex',
      voice: 'breeze',
    })
    expect(
      validators['liveChat.switchAccount']({
        sessionId: 's1',
        excludeAccountIds: ['codex'],
        reason: 'rate limit',
      }),
    ).toEqual({
      sessionId: 's1',
      excludeAccountIds: ['codex'],
      reason: 'rate limit',
    })
    expect(
      validators['liveChat.sendAudio']({ sessionId: 's1', pcm16Base64: 'AA==', sampleRate: 24000 }),
    ).toEqual({
      sessionId: 's1',
      pcm16Base64: 'AA==',
      sampleRate: 24000,
    })
    expect(() =>
      validators['liveChat.sendAudio']({ sessionId: 's1', pcm16Base64: 'AA==', sampleRate: 100 }),
    ).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    expect(() => validators['liveChat.start']({ sessionId: 's1', voice: 'bad\nvoice' })).toThrow(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })

  it('suppresses liveChat.closed when replacing a live call on the same session', async () => {
    const { provider, sessions } = createFakeProvider([makeAccount('codex', 'Codex Main')])
    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)
    const events: LiveChatHostEvent[] = []
    const manager = new LiveChatManager(registry, pool, {
      getSettings: () => ({
        liveChat: true,
        liveChatDisabledAgents: [],
        liveChatVoice: '',
        agentOrder: ['codex'],
      }),
      getSessionContext: () => ({
        sessionId: 'sess-1',
        title: 'Demo',
        cwd: '/repo',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        recentMessages: [],
      }),
      dispatchToSession: async () => ({ dispatched: true }),
      emit: (event) => events.push(event),
      log: () => {},
    })

    await manager.start({ sessionId: 'sess-1', offerSdp: 'v=0\r\nfirst\r\n' })
    events.length = 0

    await manager.start({ sessionId: 'sess-1', offerSdp: 'v=0\r\nsecond\r\n' })

    expect(sessions[0]?.stopped).toBe(true)
    expect(events.some((event) => event.type === 'liveChat.closed')).toBe(false)
    expect(manager.isActiveFor('sess-1')).toBe(true)
  })

  it('cancels an in-flight start when stop arrives before provider handshake completes', async () => {
    const registry = new LiveChatProviderRegistry()
    let releaseStart!: () => void
    let stopped = false
    const provider: LiveChatProvider = {
      id: 'codex-chatgpt',
      harness: 'codex',
      transport: 'webrtc',
      listAccounts: () => [makeAccount('codex', 'Codex Main')],
      listVoices: async () => ({ voices: [], selected: null }),
      startSession: async (options) => {
        await new Promise<void>((resolve) => {
          releaseStart = resolve
        })
        return {
          liveId: 'live-cancelled',
          providerId: 'codex-chatgpt',
          accountId: options.accountId,
          transport: 'webrtc',
          answerSdp: 'v=0\r\nanswer\r\n',
          async sendText() {},
          async speak() {},
          async sendAudio() {},
          async stop() {
            stopped = true
          },
          onEvent: () => () => {},
        }
      },
    }
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)
    const manager = new LiveChatManager(registry, pool, {
      getSettings: () => ({
        liveChat: true,
        liveChatDisabledAgents: [],
        liveChatVoice: '',
        agentOrder: ['codex'],
      }),
      getSessionContext: () => ({
        sessionId: 'sess-1',
        title: 'Demo',
        cwd: '/repo',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        recentMessages: [],
      }),
      dispatchToSession: async () => ({ dispatched: true }),
      emit: () => {},
      log: () => {},
    })

    const startPromise = manager.start({ sessionId: 'sess-1', offerSdp: 'v=0\r\noffer\r\n' })
    await Promise.resolve()
    await manager.stop({ sessionId: 'sess-1' })
    releaseStart()

    await expect(startPromise).rejects.toMatchObject({ code: 'conflict' })
    expect(stopped).toBe(true)
    expect(manager.isActiveFor('sess-1')).toBe(false)
  })

  it('auto-closes live chat and suppresses agent handoff on spoken dismissal intent', async () => {
    const { provider, sessions } = createFakeProvider([makeAccount('codex', 'Codex Main')])
    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)
    const events: LiveChatHostEvent[] = []
    const dispatched: string[] = []
    const manager = new LiveChatManager(registry, pool, {
      getSettings: () => ({
        liveChat: true,
        liveChatDisabledAgents: [],
        liveChatVoice: '',
        agentOrder: ['codex'],
      }),
      getSessionContext: () => ({
        sessionId: 'sess-1',
        title: 'Demo',
        cwd: '/repo',
        agentId: 'antigravity',
        agentName: 'Antigravity',
        recentMessages: [],
      }),
      dispatchToSession: async (_sid, prompt) => {
        dispatched.push(prompt)
        return { dispatched: true }
      },
      emit: (event) => events.push(event),
      log: () => {},
      voiceEndAfterFarewellMs: 20,
      voiceEndMaxWaitMs: 200,
    })

    await manager.start({ sessionId: 'sess-1', offerSdp: 'v=0\r\noffer\r\n' })
    sessions[0]!.emit({ type: 'transcript_done', role: 'user', text: '那你可以退下了' })
    sessions[0]!.emit({
      type: 'handoff_request',
      handoffId: 'ho-dismiss',
      prompt: '那你可以退下了',
    })
    sessions[0]!.emit({ type: 'transcript_done', role: 'assistant', text: '好的，再见。' })

    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(dispatched).toEqual([])
    expect(sessions[0]?.stopped).toBe(true)
    expect(manager.isActiveFor('sess-1')).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'liveChat.closed',
        sessionId: 'sess-1',
        reason: 'voice_ended',
      }),
    )
  })
})
