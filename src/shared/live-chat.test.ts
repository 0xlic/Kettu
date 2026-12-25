import { describe, expect, it } from 'vitest'
import { HOST_METHODS } from './agent-host'
import { HOST_REQUEST_LIMITS } from './host-request-limits'
import {
  checkLiveChatVoice,
  isLiveChatAgentEnabled,
  isLiveChatCommand,
  isLiveChatSupportedHarness,
  isLiveChatVoice,
  LIVE_CHAT_METHODS,
  LIVE_CHAT_VOICE_MAX_CHARS,
  parseLiveChatCommand,
} from './live-chat'
import { isReadMethod } from './log/requests'
import enSettings from './locales/en/settings.json'
import zhSettings from './locales/zh-CN/settings.json'
import { DEFAULT_SETTINGS } from './settings'
import { CATALOG } from './settings-catalog'
import type { AgentId, HarnessId } from './thread'

describe('parseLiveChatCommand & isLiveChatCommand', () => {
  it('parses bare /chat with optional whitespace as start with empty topic', () => {
    expect(parseLiveChatCommand('/chat')).toEqual({ kind: 'start', topic: '' })
    expect(parseLiveChatCommand('  /chat   ')).toEqual({ kind: 'start', topic: '' })
    expect(parseLiveChatCommand('/CHAT')).toEqual({ kind: 'start', topic: '' })
    expect(isLiveChatCommand('/chat')).toBe(true)
  })

  it('parses stop/off/end/close subcommands case-insensitively', () => {
    for (const word of ['stop', 'STOP', 'off', 'Off', 'end', 'END', 'close', 'Close']) {
      expect(parseLiveChatCommand(`/chat ${word}`), word).toEqual({ kind: 'stop' })
      expect(parseLiveChatCommand(`  /chat   ${word}  `), word).toEqual({ kind: 'stop' })
      expect(isLiveChatCommand(`/chat ${word}`), word).toBe(true)
    }
  })

  it('parses /chat <topic> preserving trimmed content', () => {
    expect(parseLiveChatCommand('/chat review the auth diff')).toEqual({
      kind: 'start',
      topic: 'review the auth diff',
    })
    expect(parseLiveChatCommand('  /chat   first line\nsecond line  ')).toEqual({
      kind: 'start',
      topic: 'first line\nsecond line',
    })
    expect(parseLiveChatCommand('/chat stop the flaky test')).toEqual({
      kind: 'start',
      topic: 'stop the flaky test',
    })
  })

  it('rejects non-matching commands and text', () => {
    for (const input of [
      '',
      '   ',
      '/chatgpt',
      '/chats',
      '/chat-now',
      'hello /chat',
      'please run /chat stop',
      '/voice',
    ]) {
      expect(parseLiveChatCommand(input), input).toBeNull()
      expect(isLiveChatCommand(input), input).toBe(false)
    }
  })
})

describe('isLiveChatSupportedHarness', () => {
  it('returns true for codex and false for other harnesses', () => {
    expect(isLiveChatSupportedHarness('codex')).toBe(true)
    for (const harness of ['claude-code', 'gemini', 'opencode', 'pi'] as HarnessId[]) {
      expect(isLiveChatSupportedHarness(harness), harness).toBe(false)
    }
  })
})

describe('isLiveChatAgentEnabled', () => {
  it('returns false only when the agent id is in the disabled list', () => {
    const disabled: AgentId[] = ['codex', 'codex-2' as AgentId]
    expect(isLiveChatAgentEnabled('codex', disabled)).toBe(false)
    expect(isLiveChatAgentEnabled('codex-2' as AgentId, disabled)).toBe(false)
    expect(isLiveChatAgentEnabled('claude-code', disabled)).toBe(true)
    expect(isLiveChatAgentEnabled('codex', [])).toBe(true)
  })
})

describe('isLiveChatVoice & checkLiveChatVoice', () => {
  it('accepts empty strings and clean ids up to the max length', () => {
    expect(isLiveChatVoice('')).toBe(true)
    expect(isLiveChatVoice('shimmer')).toBe(true)
    expect(isLiveChatVoice('a'.repeat(LIVE_CHAT_VOICE_MAX_CHARS))).toBe(true)
    expect(checkLiveChatVoice('alloy', 'general.liveChatVoice')).toBeNull()
  })

  it('rejects overlong strings, control characters, and non-strings', () => {
    expect(isLiveChatVoice('a'.repeat(LIVE_CHAT_VOICE_MAX_CHARS + 1))).toBe(false)
    expect(isLiveChatVoice('alloy\n')).toBe(false)
    expect(isLiveChatVoice('alloy\0')).toBe(false)
    expect(isLiveChatVoice(null)).toBe(false)
    expect(isLiveChatVoice(42)).toBe(false)
    expect(
      checkLiveChatVoice('a'.repeat(LIVE_CHAT_VOICE_MAX_CHARS + 1), 'general.liveChatVoice'),
    ).toContain('general.liveChatVoice')
  })
})

describe('liveChat host contract wiring & settings catalog', () => {
  it('registers all LIVE_CHAT_METHODS in HOST_METHODS and HOST_REQUEST_LIMITS', () => {
    expect(LIVE_CHAT_METHODS).toHaveLength(8)
    for (const method of LIVE_CHAT_METHODS) {
      expect(HOST_METHODS).toContain(method)
      expect(HOST_REQUEST_LIMITS[method]).toBeGreaterThan(0)
    }
    expect(isReadMethod('liveChat.status')).toBe(true)
    expect(isReadMethod('liveChat.voices')).toBe(true)
    expect(isReadMethod('liveChat.start')).toBe(false)
  })

  it('registers general.live-chat in settings catalog with en and zh-CN copy', () => {
    const entry = CATALOG['general.live-chat']
    expect(entry).toBeDefined()
    expect(entry.section).toBe('conversation')
    expect(entry.row).toBe('live-chat')
    expect(entry.part).toBe('host')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(true)
    expect(entry.patch?.(false, DEFAULT_SETTINGS, null)).toEqual({ general: { liveChat: false } })
    expect(enSettings.general.liveChat.name.length).toBeGreaterThan(0)
    expect(zhSettings.general.liveChat.name.length).toBeGreaterThan(0)
  })
})
