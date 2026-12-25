import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  isLiveChatMicArmed,
  registerLiveChatIpc,
  resetLiveChatMicGate,
  type LiveChatMicGateDeps,
} from './live-chat-ipc'
import type { SafeIpcHandle } from './native-plugins/ipc'
import {
  hostSettings,
  mergeSettings,
  parseSettingsFile,
  validateSettingsPatch,
  withoutAgent,
} from './settings-schema'

class FakeWebContents extends EventEmitter {
  destroyed = false
  webrtcPolicies: string[] = []
  constructor(readonly id: number) {
    super()
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  setWebRTCIPHandlingPolicy(policy: string): void {
    this.webrtcPolicies.push(policy)
  }
  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

function setupGate(deps?: LiveChatMicGateDeps) {
  let handler:
    ((caller: { window: unknown; event: unknown }, ...args: unknown[]) => unknown) | null = null
  const handle: SafeIpcHandle = (channel, arity, fn) => {
    expect(channel).toBe('liveChat:set-mic-gate')
    expect(arity).toBe(1)
    handler = fn
  }
  registerLiveChatIpc(handle, deps)
  return async (sender: FakeWebContents, active: unknown) => {
    if (!handler) throw new Error('handler not registered')
    return handler({ window: null, event: { sender } }, active)
  }
}

describe('liveChat:set-mic-gate IPC', () => {
  afterEach(() => {
    resetLiveChatMicGate()
  })

  it('rejects non-boolean arguments', async () => {
    const invoke = setupGate({ platform: 'linux' })
    const sender = new FakeWebContents(1)
    await expect(invoke(sender, 'true')).rejects.toThrow('boolean')
    expect(isLiveChatMicArmed()).toBe(false)
  })

  it('arms and disarms the microphone gate per webContents on non-darwin platforms', async () => {
    const invoke = setupGate({ platform: 'linux' })
    const a = new FakeWebContents(10)
    const b = new FakeWebContents(20)

    expect(await invoke(a, true)).toEqual({ granted: true, status: 'granted' })
    expect(isLiveChatMicArmed()).toBe(true)
    expect(isLiveChatMicArmed(10)).toBe(true)
    expect(isLiveChatMicArmed(20)).toBe(false)
    expect(a.webrtcPolicies).toEqual(['default_public_interface_only'])

    expect(await invoke(b, true)).toEqual({ granted: true, status: 'granted' })
    expect(await invoke(a, false)).toEqual({ granted: false, status: 'denied' })
    expect(isLiveChatMicArmed(10)).toBe(false)
    expect(isLiveChatMicArmed(20)).toBe(true)
    expect(isLiveChatMicArmed()).toBe(true)
    expect(a.webrtcPolicies).toEqual(['default_public_interface_only', 'disable_non_proxied_udp'])

    expect(await invoke(b, false)).toEqual({ granted: false, status: 'denied' })
    expect(isLiveChatMicArmed()).toBe(false)
    expect(b.webrtcPolicies).toEqual(['default_public_interface_only', 'disable_non_proxied_udp'])
  })

  it('checks and requests macOS microphone access via systemPreferences', async () => {
    const ask = vi.fn(async () => true)
    let status = 'not-determined'
    const invoke = setupGate({
      platform: 'darwin',
      getMediaAccessStatus: () => status,
      askForMediaAccess: ask,
    })
    const sender = new FakeWebContents(1)

    expect(await invoke(sender, true)).toEqual({ granted: true, status: 'granted' })
    expect(ask).toHaveBeenCalledWith('microphone')
    expect(isLiveChatMicArmed(1)).toBe(true)

    expect(await invoke(sender, false)).toEqual({ granted: false, status: 'denied' })
    expect(isLiveChatMicArmed(1)).toBe(false)

    status = 'restricted'
    expect(await invoke(sender, true)).toEqual({ granted: false, status: 'restricted' })
    expect(isLiveChatMicArmed(1)).toBe(false)

    status = 'not-determined'
    ask.mockResolvedValueOnce(false)
    expect(await invoke(sender, true)).toEqual({ granted: false, status: 'denied' })
    expect(isLiveChatMicArmed(1)).toBe(false)
  })

  it('revokes the mic gate on destroyed and main-frame reload, but not same-document or subframe navigation', async () => {
    const invoke = setupGate({ platform: 'linux' })
    const sender = new FakeWebContents(7)

    await invoke(sender, true)
    expect(isLiveChatMicArmed(7)).toBe(true)

    sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(isLiveChatMicArmed(7)).toBe(true)

    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(isLiveChatMicArmed(7)).toBe(true)

    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(isLiveChatMicArmed(7)).toBe(false)

    await invoke(sender, true)
    expect(isLiveChatMicArmed(7)).toBe(true)
    sender.destroy()
    expect(isLiveChatMicArmed(7)).toBe(false)
  })
})

describe('liveChat settings schema & hostSettings projection', () => {
  it('validates, merges, leniently loads, cleans up on agent removal, and projects liveChat settings', () => {
    expect(
      validateSettingsPatch({
        general: {
          liveChat: false,
          liveChatDisabledAgents: ['codex'],
          liveChatVoice: 'shimmer',
        },
      }),
    ).toEqual({
      general: {
        liveChat: false,
        liveChatDisabledAgents: ['codex'],
        liveChatVoice: 'shimmer',
      },
    })

    expect(() =>
      validateSettingsPatch({
        general: { liveChatVoice: 'x'.repeat(65) },
      }),
    ).toThrow('general.liveChatVoice')

    expect(() =>
      validateSettingsPatch({
        general: { liveChatDisabledAgents: ['codex', 'codex'] },
      }),
    ).toThrow('general.liveChatDisabledAgents')

    const parsed = parseSettingsFile({
      version: 1,
      general: {
        liveChat: false,
        liveChatDisabledAgents: ['codex', 'codex', 'not-a-valid-agent!'],
        liveChatVoice: 'alloy',
      },
    })
    expect(parsed.settings.general.liveChat).toBe(false)
    expect(parsed.settings.general.liveChatDisabledAgents).toEqual(['codex'])
    expect(parsed.settings.general.liveChatVoice).toBe('alloy')

    const projected = hostSettings(parsed.settings, 'en')
    expect(projected.liveChat).toBe(false)
    expect(projected.liveChatDisabledAgents).toEqual(['codex'])
    expect(projected.liveChatVoice).toBe('alloy')

    const withCodex = mergeSettings(DEFAULT_SETTINGS, {
      agents: { codex: { enabled: true } },
      general: { liveChatDisabledAgents: ['codex'] },
    })
    const removed = withoutAgent(withCodex, 'codex')
    expect(removed.general.liveChatDisabledAgents).toEqual([])
  })
})
