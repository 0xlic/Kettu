import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { CodexRealtimeController, type CodexRealtimeRpc } from '../codex/realtime'
import { CodexChatGptLiveProvider } from './codex-provider'
import { LiveChatProviderError, type LiveChatProviderEvent } from './provider'

function makeCodexStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'codex' as AgentId,
    name: 'Codex',
    harnessId: 'codex',
    harnessName: 'Codex',
    isDefault: true,
    registered: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '0.177.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'ChatGPT Plus', email: 'plus@example.com' },
    limits: [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 25,
        resetsAt: null,
        state: 'ok',
        observedAt: 1000,
      },
    ],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'codex app-server',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: true,
      forkAtMessage: true,
      steering: true,
      reports: true,
      context: true,
      liveContext: true,
      account: true,
      mcpHttp: true,
      prompt: null,
    },
    ...overrides,
  }
}

interface FakeRealtimeHarness {
  controller: CodexRealtimeController
  calls: Array<{ method: string; params: unknown }>
  emitNotification(method: string, params: unknown): void
  setRequestHandler(handler: (method: string, params: unknown) => Promise<unknown>): void
}

function createFakeRealtime(threadId = 'thr_live_1'): FakeRealtimeHarness {
  const calls: Array<{ method: string; params: unknown }> = []
  let customHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null

  const rpc: CodexRealtimeRpc = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params })
      if (customHandler) {
        return (await customHandler(method, params)) as T
      }
      if (method === 'thread/start') {
        return { thread: { id: threadId } } as T
      }
      return {} as T
    },
  }

  const controller = new CodexRealtimeController(rpc)
  return {
    controller,
    calls,
    emitNotification(method: string, params: unknown) {
      controller.handleNotification(method, params)
    },
    setRequestHandler(handler) {
      customHandler = handler
    },
  }
}

describe('CodexChatGptLiveProvider', () => {
  it('starts an ephemeral thread, resolves answerSdp on sdp event, and maps realtime events', async () => {
    const fake = createFakeRealtime('thr_ephem_1')
    fake.setRequestHandler(async (method) => {
      if (method === 'thread/start') return { thread: { id: 'thr_ephem_1' } }
      if (method === 'thread/realtime/start') {
        queueMicrotask(() => {
          fake.emitNotification('thread/realtime/started', {
            threadId: 'thr_ephem_1',
            realtimeSessionId: 'rt_1',
            version: 'v3',
          })
          fake.emitNotification('thread/realtime/sdp', {
            threadId: 'thr_ephem_1',
            sdp: 'v=0\r\nanswer-sdp',
          })
        })
        return {}
      }
      return {}
    })

    const provider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => [makeCodexStatus()],
      ensureCodexRealtime: async () => fake.controller,
      defaultCwd: () => '/tmp/default',
      createLiveId: () => 'live_1',
    })

    const session = await provider.startSession({
      accountId: 'codex',
      cwd: '/work/repo',
      voice: 'breeze',
      systemPrompt: 'Be concise',
      initialItems: [{ role: 'user', text: 'Let us discuss auth' }],
      offerSdp: 'v=0\r\noffer-sdp',
    })

    expect(session.liveId).toBe('live_1')
    expect(session.answerSdp).toBe('v=0\r\nanswer-sdp')
    expect(session.transport).toBe('webrtc')
    expect(session.providerId).toBe('codex-chatgpt')
    expect(fake.calls[0]).toMatchObject({
      method: 'thread/start',
      params: {
        ephemeral: true,
        modelProvider: 'openai',
        approvalPolicy: 'untrusted',
        sandbox: 'read-only',
        cwd: '/work/repo',
        config: { realtime: { voice: 'breeze' } },
      },
    })
    expect(fake.calls[1]).toMatchObject({
      method: 'thread/realtime/start',
      params: {
        threadId: 'thr_ephem_1',
        version: 'v3',
        outputModality: 'audio',
        transport: { type: 'webrtc', sdp: 'v=0\r\noffer-sdp\r\n' },
        prompt: 'Be concise',
        includeStartupContext: false,
        clientManagedHandoffs: true,
      },
    })

    const received: LiveChatProviderEvent[] = []
    session.onEvent((event) => received.push(event))

    fake.emitNotification('thread/realtime/itemAdded', {
      threadId: 'thr_ephem_1',
      item: { type: 'input_audio_buffer.speech_started' },
    })
    fake.emitNotification('thread/realtime/transcript/delta', {
      threadId: 'thr_ephem_1',
      role: 'user',
      delta: 'Refactor ',
    })
    fake.emitNotification('thread/realtime/transcript/done', {
      threadId: 'thr_ephem_1',
      role: 'user',
      text: 'Refactor login flow',
    })
    fake.emitNotification('thread/realtime/outputAudio/delta', {
      threadId: 'thr_ephem_1',
      audio: { data: 'AAAA', sampleRate: 24000, numChannels: 1 },
    })
    fake.emitNotification('thread/realtime/itemAdded', {
      threadId: 'thr_ephem_1',
      item: { type: 'response.cancelled' },
    })
    fake.emitNotification('thread/realtime/itemAdded', {
      threadId: 'thr_ephem_1',
      item: {
        type: 'handoff_request',
        handoff_id: 'ho_1',
        input_transcript: 'Update src/auth.ts to support PKCE',
      },
    })
    fake.emitNotification('thread/realtime/error', {
      threadId: 'thr_ephem_1',
      message: '429 rate limit exceeded',
    })
    fake.emitNotification('thread/realtime/closed', {
      threadId: 'thr_ephem_1',
      reason: 'peer_closed',
    })

    expect(received).toEqual([
      { type: 'speech_started' },
      { type: 'transcript_delta', role: 'user', delta: 'Refactor ' },
      { type: 'transcript_done', role: 'user', text: 'Refactor login flow' },
      { type: 'audio_delta', pcm16Base64: 'AAAA', sampleRate: 24000 },
      { type: 'response_cancelled' },
      {
        type: 'handoff_request',
        handoffId: 'ho_1',
        prompt: 'Update src/auth.ts to support PKCE',
      },
      {
        type: 'error',
        message: '429 rate limit exceeded',
        kind: 'rate-limit',
        retryable: true,
      },
      { type: 'closed', reason: 'peer_closed' },
    ])

    await session.sendText('developer', 'Task started')
    await session.speak('Done updating auth.')
    await session.sendAudio?.('BBBB', 16000)
    await session.stop()

    expect(fake.calls.map((c) => c.method)).toContain('thread/realtime/appendText')
    expect(fake.calls.map((c) => c.method)).toContain('thread/realtime/appendSpeech')
    expect(fake.calls.map((c) => c.method)).toContain('thread/realtime/appendAudio')
    expect(fake.calls.map((c) => c.method)).toContain('thread/realtime/stop')
  })

  it('cleans up ephemeral realtime thread when startup fails with an error event or timeout', async () => {
    const errorFake = createFakeRealtime('thr_err_1')
    errorFake.setRequestHandler(async (method) => {
      if (method === 'thread/start') return { thread: { id: 'thr_err_1' } }
      if (method === 'thread/realtime/start') {
        queueMicrotask(() => {
          errorFake.emitNotification('thread/realtime/error', {
            threadId: 'thr_err_1',
            message: '401 Unauthorized token expired',
          })
        })
        return {}
      }
      return {}
    })

    const errorProvider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => [makeCodexStatus()],
      ensureCodexRealtime: async () => errorFake.controller,
      defaultCwd: () => '/tmp',
    })

    await expect(
      errorProvider.startSession({
        accountId: 'codex',
        cwd: '/tmp',
        offerSdp: 'v=0\r\noffer',
      }),
    ).rejects.toMatchObject({
      name: 'LiveChatProviderError',
      kind: 'auth-expired',
      retryable: true,
    })
    expect(errorFake.calls.some((c) => c.method === 'thread/realtime/stop')).toBe(true)

    const timeoutFake = createFakeRealtime('thr_timeout_1')
    const timeoutProvider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => [makeCodexStatus()],
      ensureCodexRealtime: async () => timeoutFake.controller,
      defaultCwd: () => '/tmp',
      startTimeoutMs: 20,
    })

    await expect(
      timeoutProvider.startSession({
        accountId: 'codex',
        cwd: '/tmp',
        offerSdp: 'v=0\r\noffer',
      }),
    ).rejects.toBeInstanceOf(LiveChatProviderError)
    expect(timeoutFake.calls.some((c) => c.method === 'thread/realtime/stop')).toBe(true)
  })

  it('lists voices from readVoiceSettings and falls back to listVoices when unavailable', async () => {
    const primaryFake = createFakeRealtime()
    primaryFake.setRequestHandler(async (method) => {
      if (method === 'account/voiceSettings/read') {
        return {
          selected: 'sol',
          voices: [
            {
              voice: 'sol',
              name: 'Sol',
              description: 'Warm and clear',
              accent: 'US',
              previewUrl: null,
            },
          ],
        }
      }
      return {}
    })

    const provider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => [makeCodexStatus()],
      ensureCodexRealtime: async () => primaryFake.controller,
      defaultCwd: () => '/tmp',
    })

    expect(await provider.listVoices('codex')).toEqual({
      selected: 'sol',
      voices: [{ id: 'sol', name: 'Sol', description: 'Warm and clear', accent: 'US' }],
    })

    const fallbackFake = createFakeRealtime()
    fallbackFake.setRequestHandler(async (method) => {
      if (method === 'account/voiceSettings/read') {
        throw new Error('Method not found')
      }
      if (method === 'thread/realtime/listVoices') {
        return {
          voices: {
            v1: ['alloy'],
            v2: ['breeze', 'ember'],
            v3: ['cedar', 'marin'],
            defaultV1: 'alloy',
            defaultV2: 'breeze',
          },
        }
      }
      return {}
    })

    const fallbackProvider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => [makeCodexStatus()],
      ensureCodexRealtime: async () => fallbackFake.controller,
      defaultCwd: () => '/tmp',
    })

    expect(await fallbackProvider.listVoices('codex')).toEqual({
      selected: 'breeze',
      voices: [
        { id: 'cedar', name: 'Cedar' },
        { id: 'marin', name: 'Marin' },
      ],
    })
  })
})
