import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { LiveChatAccountPool } from './account-pool'
import { CodexChatGptLiveProvider } from './codex-provider'
import {
  LiveChatProviderError,
  LiveChatProviderRegistry,
  type LiveChatProvider,
  type LiveChatProviderSession,
} from './provider'

function makeAgentStatus(id: AgentId, overrides: Partial<AgentStatus> = {}): AgentStatus {
  const harnessId = id.startsWith('codex') ? 'codex' : 'claude-code'
  return {
    id,
    name: id,
    harnessId,
    harnessName: harnessId === 'codex' ? 'Codex' : 'Claude Code',
    isDefault: id === harnessId,
    registered: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '0.177.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'ChatGPT Plus', email: `${id}@example.com` },
    limits: [],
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

function makeFakeSession(accountId: AgentId): LiveChatProviderSession {
  return {
    liveId: `live-${accountId}`,
    providerId: 'codex-chatgpt',
    accountId,
    transport: 'webrtc',
    answerSdp: `v=0\r\nanswer-${accountId}`,
    async sendText() {},
    async speak() {},
    async stop() {},
    onEvent: () => () => {},
  }
}

describe('LiveChatAccountPool', () => {
  it('filters ChatGPT subscription accounts and excludes api_key, none, gateway, expired, and disabled accounts', () => {
    const statuses: AgentStatus[] = [
      makeAgentStatus('codex', {
        name: 'Codex Main',
        account: { kind: 'account', label: 'ChatGPT Pro', email: 'main@example.com' },
      }),
      makeAgentStatus('codex~api' as AgentId, {
        name: 'Codex API',
        account: { kind: 'api_key', label: 'OpenAI API key', email: null },
      }),
      makeAgentStatus('codex~none' as AgentId, {
        name: 'Codex Signed Out',
        signIn: 'required',
        account: { kind: 'none', label: '', email: null },
      }),
      makeAgentStatus('codex~gw' as AgentId, {
        name: 'Codex Gateway',
        account: { kind: 'gateway', label: 'Custom Gateway', email: null },
      }),
      makeAgentStatus('codex~expired' as AgentId, {
        name: 'Codex Expired',
        credentialExpired: true,
        account: { kind: 'account', label: 'ChatGPT Plus', email: 'exp@example.com' },
      }),
      makeAgentStatus('codex~muted' as AgentId, {
        name: 'Codex Excluded',
        account: { kind: 'account', label: 'ChatGPT Plus', email: 'muted@example.com' },
      }),
      makeAgentStatus('claude-code', {
        name: 'Claude Code',
        account: { kind: 'account', label: 'Claude Max', email: 'claude@example.com' },
      }),
    ]

    const provider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => statuses,
      ensureCodexRealtime: async () => {
        throw new Error('not called')
      },
      defaultCwd: () => '/tmp',
    })

    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)

    const status = pool.listPool({
      enabled: true,
      disabledAgents: ['codex~muted' as AgentId],
    })

    expect(status.available).toBe(true)
    expect(status.accounts.map((a) => [a.agentId, a.eligible, a.reason])).toEqual([
      ['codex', true, undefined],
      ['codex~api', false, 'no-subscription'],
      ['codex~none', false, 'signed-out'],
      ['codex~gw', false, 'no-subscription'],
      ['codex~expired', false, 'credential-expired'],
      ['codex~muted', false, 'disabled'],
    ])
  })

  it('sorts eligible accounts by remaining quota (>= 15% diff), deprioritizes exhausted accounts, and tie-breaks by agentOrder', () => {
    const statuses: AgentStatus[] = [
      makeAgentStatus('codex', {
        limits: [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 100,
            resetsAt: null,
            state: 'reached',
            observedAt: 1,
          },
        ],
      }),
      makeAgentStatus('codex~b' as AgentId, {
        limits: [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 45,
            resetsAt: null,
            state: 'ok',
            observedAt: 1,
          },
        ],
      }),
      makeAgentStatus('codex~a' as AgentId, {
        limits: [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 10,
            resetsAt: null,
            state: 'ok',
            observedAt: 1,
          },
        ],
      }),
      makeAgentStatus('codex~c' as AgentId, {
        limits: [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 18,
            resetsAt: null,
            state: 'ok',
            observedAt: 1,
          },
        ],
      }),
    ]

    const provider = new CodexChatGptLiveProvider({
      listAgentStatuses: () => statuses,
      ensureCodexRealtime: async () => {
        throw new Error('not called')
      },
      defaultCwd: () => '/tmp',
    })
    const registry = new LiveChatProviderRegistry()
    registry.register(provider)
    const pool = new LiveChatAccountPool(registry)

    // codex~c (82% left) vs codex~a (90% left): diff is 8% < 15%, so agentOrder wins -> codex~c first.
    // codex~b (55% left): diff >= 15% behind both -> after them.
    // codex (0% left / exhausted): always last.
    const ordered = pool.selectCandidates({
      disabledAgents: [],
      agentOrder: ['codex~c' as AgentId, 'codex~a' as AgentId, 'codex~b' as AgentId, 'codex'],
    })
    expect(ordered.map((a) => a.agentId)).toEqual(['codex~c', 'codex~a', 'codex~b', 'codex'])

    // When preferredAccountId is specified and eligible, it goes first.
    const preferred = pool.selectCandidates({
      disabledAgents: [],
      preferredAccountId: 'codex~b' as AgentId,
      agentOrder: ['codex~c' as AgentId, 'codex~a' as AgentId, 'codex~b' as AgentId, 'codex'],
    })
    expect(preferred[0]?.agentId).toBe('codex~b')
  })

  it('automatically fails over on startup error, records cooldown, expires cooldown, and clears on recovery', async () => {
    let clock = 10_000
    const attempts: AgentId[] = []

    const fakeProvider: LiveChatProvider = {
      id: 'codex-chatgpt',
      harness: 'codex',
      transport: 'webrtc',
      listAccounts: () => [
        {
          agentId: 'codex',
          providerId: 'codex-chatgpt',
          label: 'Codex 1',
          email: 'one@example.com',
          enabled: true,
          eligible: true,
          remainingPercent: 80,
          cooldownUntil: null,
        },
        {
          agentId: 'codex~backup' as AgentId,
          providerId: 'codex-chatgpt',
          label: 'Codex 2',
          email: 'two@example.com',
          enabled: true,
          eligible: true,
          remainingPercent: 75,
          cooldownUntil: null,
        },
      ],
      async listVoices() {
        return { voices: [], selected: null }
      },
      async startSession(options) {
        attempts.push(options.accountId)
        if (options.accountId === 'codex') {
          throw new LiveChatProviderError('429 rate limit exceeded', 'rate-limit', true, 300_000)
        }
        return makeFakeSession(options.accountId)
      },
    }

    const registry = new LiveChatProviderRegistry()
    registry.register(fakeProvider)
    const pool = new LiveChatAccountPool(registry, { now: () => clock })

    const acquired = await pool.acquireAndStart({
      disabledAgents: [],
      agentOrder: ['codex', 'codex~backup' as AgentId],
      cwd: '/repo',
      offerSdp: 'v=0\r\noffer',
    })

    expect(attempts).toEqual(['codex', 'codex~backup'])
    expect(acquired.account.agentId).toBe('codex~backup')
    expect(acquired.switchedFrom).toEqual({
      accountId: 'codex',
      reason: '429 rate limit exceeded',
    })

    // First account is now in cooldown.
    const duringCooldown = pool.listPool({ enabled: true, disabledAgents: [] })
    expect(duringCooldown.accounts[0]).toMatchObject({
      agentId: 'codex',
      eligible: false,
      reason: 'cooldown',
      cooldownUntil: 310_000,
    })

    // Manual clearCooldown restores eligibility immediately.
    pool.clearCooldown('codex')
    expect(pool.getCooldown('codex')).toBeNull()
    expect(pool.listPool({ enabled: true, disabledAgents: [] }).accounts[0]?.eligible).toBe(true)

    // Natural cooldown expiry also restores eligibility.
    pool.markFailed('codex', { kind: 'transient', message: 'timeout', cooldownMs: 60_000 })
    expect(pool.getCooldown('codex')).not.toBeNull()
    clock += 60_000
    expect(pool.getCooldown('codex')).toBeNull()
  })
})
