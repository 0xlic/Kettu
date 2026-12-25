// Unit tests for Codex App Server realtime protocol parsing, CodexRealtimeController RPC/event
// handling, backing-turn interruption guards, and CodexConnection realtime integration.

import { describe, expect, it } from 'vitest'
import type { ConnectionHooks } from '../connection'
import { FakeAppServer, threadResponse, turn } from '../testing/fake-app-server'
import { CodexConnection, isCodexConnection } from './connection'
import {
  CodexRealtimeController,
  parseCodexRealtimeNotification,
  type CodexRealtimeEvent,
  type CodexRealtimeRpc,
} from './realtime'

interface RecordedCall {
  method: string
  params: unknown
}

function createFakeRpc(
  responder: (method: string, params: unknown) => unknown | Promise<unknown> = () => ({}),
) {
  const calls: RecordedCall[] = []
  const logs: Array<{ level: string; message: string }> = []
  const rpc: CodexRealtimeRpc = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params })
      return (await responder(method, params)) as T
    },
    log(level, message) {
      logs.push({ level, message })
    },
  }
  return { rpc, calls, logs }
}

function createHooks() {
  const ignored: string[] = []
  const logs: string[] = []
  const value: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: (_id, what) => ignored.push(what),
    log: (_level, message) => logs.push(message),
  }
  return { value, ignored, logs }
}

describe('parseCodexRealtimeNotification', () => {
  it('parses thread/realtime/started', () => {
    expect(
      parseCodexRealtimeNotification('thread/realtime/started', {
        threadId: 'thr-1',
        realtimeSessionId: 'rt-abc',
        version: 'v3',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'started', realtimeSessionId: 'rt-abc', version: 'v3' },
    })

    expect(
      parseCodexRealtimeNotification('thread/realtime/started', {
        threadId: 'thr-1',
        realtimeSessionId: null,
        version: 'v2',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'started', realtimeSessionId: null, version: 'v2' },
    })
  })

  it('parses thread/realtime/sdp', () => {
    expect(
      parseCodexRealtimeNotification('thread/realtime/sdp', {
        threadId: 'thr-1',
        sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'sdp', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' },
    })
  })

  it('parses transcript delta and transcript done notifications', () => {
    expect(
      parseCodexRealtimeNotification('thread/realtime/transcript/delta', {
        threadId: 'thr-1',
        role: 'assistant',
        delta: 'Hello ',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'transcriptDelta', role: 'assistant', delta: 'Hello ' },
    })

    expect(
      parseCodexRealtimeNotification('thread/realtime/transcript/done', {
        threadId: 'thr-1',
        role: 'user',
        text: 'Check git status',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'transcriptDone', role: 'user', text: 'Check git status' },
    })
  })

  it('parses thread/realtime/outputAudio/delta', () => {
    expect(
      parseCodexRealtimeNotification('thread/realtime/outputAudio/delta', {
        threadId: 'thr-1',
        audio: {
          data: 'AAAA',
          sampleRate: 24_000,
          numChannels: 1,
          samplesPerChannel: 480,
          itemId: 'item-1',
        },
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: {
        type: 'outputAudioDelta',
        audio: {
          data: 'AAAA',
          sampleRate: 24_000,
          numChannels: 1,
          samplesPerChannel: 480,
          itemId: 'item-1',
        },
      },
    })
  })

  it('parses thread/realtime/itemAdded for speech_started, response.cancelled, and handoff_request', () => {
    expect(
      parseCodexRealtimeNotification('thread/realtime/itemAdded', {
        threadId: 'thr-1',
        item: { type: 'input_audio_buffer.speech_started', audio_start_ms: 120 },
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: {
        type: 'itemAdded',
        item: { type: 'input_audio_buffer.speech_started', audio_start_ms: 120 },
        parsed: { kind: 'speechStarted' },
      },
    })

    expect(
      parseCodexRealtimeNotification('thread/realtime/itemAdded', {
        threadId: 'thr-1',
        item: { type: 'response.cancelled' },
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: {
        type: 'itemAdded',
        item: { type: 'response.cancelled' },
        parsed: { kind: 'responseCancelled' },
      },
    })

    const handoffItem = {
      type: 'handoff_request',
      handoff_id: 'ho-42',
      item_id: 'itm-9',
      input_transcript: 'Run the test suite',
      active_transcript: [
        { role: 'user', text: 'Run the test suite' },
        { role: 'assistant', text: 'Sure, running it now.' },
        { role: 123, text: 'malformed entry ignored' },
      ],
    }
    expect(
      parseCodexRealtimeNotification('thread/realtime/itemAdded', {
        threadId: 'thr-1',
        item: handoffItem,
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: {
        type: 'itemAdded',
        item: handoffItem,
        parsed: {
          kind: 'handoffRequest',
          handoffId: 'ho-42',
          itemId: 'itm-9',
          inputTranscript: 'Run the test suite',
          activeTranscript: [
            { role: 'user', text: 'Run the test suite' },
            { role: 'assistant', text: 'Sure, running it now.' },
          ],
        },
      },
    })

    expect(
      parseCodexRealtimeNotification('thread/realtime/itemAdded', {
        threadId: 'thr-1',
        item: { type: 'some.future.event', value: 1 },
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: {
        type: 'itemAdded',
        item: { type: 'some.future.event', value: 1 },
        parsed: { kind: 'unknown', itemType: 'some.future.event' },
      },
    })
  })

  it('parses thread/realtime/error and thread/realtime/closed', () => {
    expect(
      parseCodexRealtimeNotification('thread/realtime/error', {
        threadId: 'thr-1',
        message: 'ICE connection failed',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'error', message: 'ICE connection failed' },
    })

    expect(
      parseCodexRealtimeNotification('thread/realtime/closed', {
        threadId: 'thr-1',
        reason: 'client_stopped',
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'closed', reason: 'client_stopped' },
    })

    expect(
      parseCodexRealtimeNotification('thread/realtime/closed', {
        threadId: 'thr-1',
        reason: null,
      }),
    ).toEqual({
      threadId: 'thr-1',
      event: { type: 'closed', reason: null },
    })
  })

  it('returns null without throwing on malformed or unknown notifications', () => {
    expect(parseCodexRealtimeNotification('turn/started', { threadId: 'thr-1' })).toBeNull()
    expect(parseCodexRealtimeNotification('thread/realtime/started', null)).toBeNull()
    expect(parseCodexRealtimeNotification('thread/realtime/started', 'bad')).toBeNull()
    expect(parseCodexRealtimeNotification('thread/realtime/started', {})).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/started', {
        threadId: 'thr-1',
        version: 'v99',
      }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/sdp', { threadId: 'thr-1', sdp: '' }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/transcript/delta', {
        threadId: 'thr-1',
        role: 'user',
        delta: 42,
      }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/transcript/done', {
        threadId: 'thr-1',
        role: null,
        text: 'hi',
      }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/outputAudio/delta', {
        threadId: 'thr-1',
        audio: { data: 'AA', sampleRate: 0, numChannels: 1 },
      }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/itemAdded', { threadId: 'thr-1' }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/error', { threadId: 'thr-1', message: 500 }),
    ).toBeNull()
    expect(
      parseCodexRealtimeNotification('thread/realtime/unknown', { threadId: 'thr-1' }),
    ).toBeNull()
  })
})

describe('CodexRealtimeController', () => {
  it('starts an ephemeral read-only OpenAI thread with optional voice and model', async () => {
    const { rpc, calls } = createFakeRpc((method) => {
      if (method === 'thread/start') return threadResponse('ephem-1')
      return {}
    })
    const controller = new CodexRealtimeController(rpc)

    const result = await controller.startEphemeralThread({
      cwd: '/workspace/kettu',
      voice: 'cedar',
      model: 'gpt-5',
    })

    expect(result).toEqual({ threadId: 'ephem-1' })
    expect(controller.isEphemeralThread('ephem-1')).toBe(true)
    expect(calls).toEqual([
      {
        method: 'thread/start',
        params: {
          ephemeral: true,
          modelProvider: 'openai',
          approvalPolicy: 'untrusted',
          sandbox: 'read-only',
          cwd: '/workspace/kettu',
          model: 'gpt-5',
          config: { realtime: { voice: 'cedar' } },
        },
      },
    ])
  })

  it('omits config and model when not provided to startEphemeralThread', async () => {
    const { rpc, calls } = createFakeRpc(() => threadResponse('ephem-2'))
    const controller = new CodexRealtimeController(rpc)

    await controller.startEphemeralThread({ cwd: '/tmp/neutral' })

    expect(calls).toEqual([
      {
        method: 'thread/start',
        params: {
          ephemeral: true,
          modelProvider: 'openai',
          approvalPolicy: 'untrusted',
          sandbox: 'read-only',
          cwd: '/tmp/neutral',
        },
      },
    ])
  })

  it('calls exact JSON-RPC methods for startRealtime, append*, voice queries, and stopRealtime', async () => {
    const { rpc, calls } = createFakeRpc((method) => {
      if (method === 'thread/start') return threadResponse('ephem-1')
      if (method === 'thread/realtime/listVoices') {
        return {
          voices: {
            v1: ['alloy'],
            v2: ['cedar', 'marin'],
            v3: ['cedar'],
            defaultV1: 'alloy',
            defaultV2: 'cedar',
          },
        }
      }
      if (method === 'account/voiceSettings/read') {
        return {
          selected: 'cedar',
          voices: [
            {
              voice: 'cedar',
              name: 'Cedar',
              description: 'Warm',
              accent: null,
              previewUrl: null,
            },
          ],
        }
      }
      return {}
    })
    const controller = new CodexRealtimeController(rpc)
    const { threadId } = await controller.startEphemeralThread({ cwd: '/tmp' })

    await controller.startRealtime({
      threadId,
      outputModality: 'audio',
      transport: { type: 'webrtc', sdp: 'v=0\r\n' },
      version: 'v3',
      includeStartupContext: false,
      clientManagedHandoffs: true,
      delegationAckFiller: false,
      voiceSessionId: 'vs-1',
      initialItems: [{ role: 'developer', text: 'Be concise.' }],
    })
    await controller.appendText({ threadId, text: 'Hello', role: 'user' })
    await controller.appendSpeech({ threadId, text: 'Done running tests.' })
    await controller.appendAudio({
      threadId,
      audio: { data: 'AAEC', sampleRate: 24_000, numChannels: 1 },
    })
    const voices = await controller.listVoices()
    const settings = await controller.readVoiceSettings('en')
    const defaultSettings = await controller.readVoiceSettings()

    const received: CodexRealtimeEvent[] = []
    controller.onEvent(threadId, (event) => received.push(event))
    await controller.stopRealtime(threadId)

    expect(controller.isEphemeralThread(threadId)).toBe(false)
    // Listeners were cleaned up on stopRealtime.
    controller.handleNotification('thread/realtime/error', { threadId, message: 'late' })
    expect(received).toEqual([])

    expect(voices.voices.defaultV2).toBe('cedar')
    expect(settings.selected).toBe('cedar')
    expect(defaultSettings.selected).toBe('cedar')

    expect(calls.slice(1)).toEqual([
      {
        method: 'thread/realtime/start',
        params: {
          threadId: 'ephem-1',
          outputModality: 'audio',
          transport: { type: 'webrtc', sdp: 'v=0\r\n' },
          version: 'v3',
          includeStartupContext: false,
          clientManagedHandoffs: true,
          delegationAckFiller: false,
          voiceSessionId: 'vs-1',
          initialItems: [{ role: 'developer', text: 'Be concise.' }],
        },
      },
      {
        method: 'thread/realtime/appendText',
        params: { threadId: 'ephem-1', text: 'Hello', role: 'user' },
      },
      {
        method: 'thread/realtime/appendSpeech',
        params: { threadId: 'ephem-1', text: 'Done running tests.' },
      },
      {
        method: 'thread/realtime/appendAudio',
        params: {
          threadId: 'ephem-1',
          audio: {
            data: 'AAEC',
            sampleRate: 24_000,
            numChannels: 1,
            samplesPerChannel: null,
            itemId: null,
          },
        },
      },
      { method: 'thread/realtime/listVoices', params: {} },
      { method: 'account/voiceSettings/read', params: { spokenLanguage: 'en' } },
      { method: 'account/voiceSettings/read', params: {} },
      { method: 'thread/realtime/stop', params: { threadId: 'ephem-1' } },
    ])
  })

  it('routes realtime notifications strictly by threadId and supports unsubscribe', () => {
    const { rpc } = createFakeRpc()
    const controller = new CodexRealtimeController(rpc)

    const aEvents: CodexRealtimeEvent[] = []
    const bEvents: CodexRealtimeEvent[] = []
    const offA = controller.onEvent('thr-a', (event) => aEvents.push(event))
    controller.onEvent('thr-b', (event) => bEvents.push(event))

    expect(
      controller.handleNotification('thread/realtime/transcript/delta', {
        threadId: 'thr-a',
        role: 'assistant',
        delta: 'Hi',
      }),
    ).toBe(true)
    expect(
      controller.handleNotification('thread/realtime/sdp', {
        threadId: 'thr-b',
        sdp: 'v=0\r\n',
      }),
    ).toBe(true)

    offA()
    expect(
      controller.handleNotification('thread/realtime/transcript/done', {
        threadId: 'thr-a',
        role: 'assistant',
        text: 'Hi there',
      }),
    ).toBe(true)

    expect(aEvents).toEqual([{ type: 'transcriptDelta', role: 'assistant', delta: 'Hi' }])
    expect(bEvents).toEqual([{ type: 'sdp', sdp: 'v=0\r\n' }])
  })

  it('interrupts unexpected turn/started on ephemeral realtime threads when blockBackingTurns is active', async () => {
    const { rpc, calls } = createFakeRpc((method) => {
      if (method === 'thread/start') return threadResponse('ephem-guard')
      return {}
    })
    const controller = new CodexRealtimeController(rpc)
    await controller.startEphemeralThread({ cwd: '/tmp' })

    // Unexpected turn on the ephemeral realtime thread is intercepted and interrupted.
    const handled = controller.handleNotification('turn/started', {
      threadId: 'ephem-guard',
      turn: turn('turn-99'),
    })
    expect(handled).toBe(true)

    // Normal threads are NOT intercepted.
    const normalHandled = controller.handleNotification('turn/started', {
      threadId: 'regular-thread',
      turn: turn('turn-100'),
    })
    expect(normalHandled).toBe(false)

    // Account notifications are never intercepted even if they carry an ephemeral threadId.
    expect(
      controller.handleNotification('account/rateLimits/updated', {
        threadId: 'ephem-guard',
        rateLimits: {},
      }),
    ).toBe(false)

    await Promise.resolve()
    expect(calls[1]).toEqual({
      method: 'turn/interrupt',
      params: { threadId: 'ephem-guard', turnId: 'turn-99' },
    })
  })

  it('does not interrupt backing turns when blockBackingTurns is explicitly false', async () => {
    const { rpc, calls } = createFakeRpc((method) => {
      if (method === 'thread/start') return threadResponse('ephem-open')
      return {}
    })
    const controller = new CodexRealtimeController(rpc)
    await controller.startEphemeralThread({ cwd: '/tmp', blockBackingTurns: false })

    expect(
      controller.handleNotification('turn/started', {
        threadId: 'ephem-open',
        turn: turn('turn-1'),
      }),
    ).toBe(true)

    await Promise.resolve()
    expect(calls.filter((call) => call.method === 'turn/interrupt')).toEqual([])
  })

  it('notifies subscribers of closure and clears state on dispose', async () => {
    const { rpc } = createFakeRpc(() => threadResponse('ephem-drop'))
    const controller = new CodexRealtimeController(rpc)
    await controller.startEphemeralThread({ cwd: '/tmp' })

    const events: CodexRealtimeEvent[] = []
    controller.onEvent('ephem-drop', (event) => events.push(event))

    controller.dispose('Connection lost')
    controller.dispose('Second dispose is a no-op')

    expect(events).toEqual([{ type: 'closed', reason: 'Connection lost' }])
    expect(controller.isEphemeralThread('ephem-drop')).toBe(false)
  })
})

describe('CodexConnection realtime integration', () => {
  it('routes realtime notifications to connection.realtime, guards ephemeral turns, and disposes on close', async () => {
    const server = new FakeAppServer()
    server.on('thread/start', () => threadResponse('ephem-conn-1'))
    server.on('thread/realtime/start', () => ({}))
    server.on('turn/interrupt', () => ({}))

    const h = createHooks()
    const connection = new CodexConnection(server.transport, h.value)
    expect(isCodexConnection(connection)).toBe(true)
    expect(isCodexConnection(null)).toBe(false)

    await connection.initialize('1.0.0')

    const { threadId } = await connection.realtime.startEphemeralThread({
      cwd: '/workspace/demo',
      voice: 'marin',
    })
    const events: CodexRealtimeEvent[] = []
    connection.realtime.onEvent(threadId, (event) => events.push(event))

    await connection.realtime.startRealtime({
      threadId,
      outputModality: 'audio',
      transport: { type: 'websocket' },
      version: 'v3',
    })

    server.notify('thread/realtime/started', {
      threadId,
      realtimeSessionId: 'rt-conn-1',
      version: 'v3',
    })
    server.notify('thread/realtime/itemAdded', {
      threadId,
      item: {
        type: 'handoff_request',
        handoff_id: 'ho-conn-1',
        input_transcript: 'Open README.md',
        active_transcript: [{ role: 'user', text: 'Open README.md' }],
      },
    })
    server.notify('turn/started', {
      threadId,
      turn: turn('unwanted-turn-1'),
    })

    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(events).toEqual([
      { type: 'started', realtimeSessionId: 'rt-conn-1', version: 'v3' },
      {
        type: 'itemAdded',
        item: {
          type: 'handoff_request',
          handoff_id: 'ho-conn-1',
          input_transcript: 'Open README.md',
          active_transcript: [{ role: 'user', text: 'Open README.md' }],
        },
        parsed: {
          kind: 'handoffRequest',
          handoffId: 'ho-conn-1',
          itemId: null,
          inputTranscript: 'Open README.md',
          activeTranscript: [{ role: 'user', text: 'Open README.md' }],
        },
      },
    ])
    expect(
      server.requests.some(
        (req) =>
          req.method === 'turn/interrupt' &&
          req.params.threadId === threadId &&
          req.params.turnId === 'unwanted-turn-1',
      ),
    ).toBe(true)
    // Realtime notifications must not surface as ignored Codex notifications.
    expect(h.ignored).toEqual([])

    connection.close()
    await connection.closed

    expect(events[events.length - 1]).toEqual({ type: 'closed', reason: 'Connection closed' })
  })
})
