// Multi-account live chat pool with quota-aware balancing, cooldowns, and automatic failover.

import type {
  LiveChatAccountInfo,
  LiveChatPoolStatus,
  LiveChatSwitchNotice,
} from '@shared/live-chat'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'
import {
  classifyLiveChatError,
  defaultLiveChatCooldownMs,
  LiveChatProviderError,
  type LiveChatErrorKind,
  type LiveChatInitialItem,
  type LiveChatProviderRegistry,
  type LiveChatProviderSession,
} from './provider'

const QUOTA_PREFERENCE_DIFF = 15

export interface LiveChatAccountCooldown {
  until: number
  reason: string
  kind: LiveChatErrorKind
}

export interface LiveChatPoolListOptions {
  enabled: boolean
  disabledAgents: readonly AgentId[]
  agentOrder?: readonly AgentId[]
  activeAccountId?: AgentId | null
  activeSessionId?: string | null
}

export interface LiveChatSelectOptions {
  disabledAgents: readonly AgentId[]
  agentOrder?: readonly AgentId[]
  preferredAccountId?: AgentId
  excludeAccountIds?: readonly AgentId[]
}

export interface LiveChatAcquireOptions {
  disabledAgents: readonly AgentId[]
  agentOrder?: readonly AgentId[]
  preferredAccountId?: AgentId
  excludeAccountIds?: readonly AgentId[]
  cwd: string
  voice?: string
  model?: string
  systemPrompt?: string
  initialItems?: LiveChatInitialItem[]
  offerSdp?: string
  voiceSessionId?: string
}

export interface LiveChatAcquireResult {
  session: LiveChatProviderSession
  account: LiveChatAccountInfo
  switchedFrom: LiveChatSwitchNotice | null
}

function orderIndexMap(agentOrder?: readonly AgentId[]): Map<AgentId, number> {
  const map = new Map<AgentId, number>()
  if (!agentOrder) return map
  for (let i = 0; i < agentOrder.length; i += 1) {
    if (!map.has(agentOrder[i])) map.set(agentOrder[i], i)
  }
  return map
}

function isQuotaExhausted(account: LiveChatAccountInfo): boolean {
  return (
    account.remainingPercent !== null &&
    account.remainingPercent !== undefined &&
    account.remainingPercent <= 0
  )
}

function errorDetails(error: unknown): {
  kind: LiveChatErrorKind
  message: string
  cooldownMs: number
} {
  if (error instanceof LiveChatProviderError) {
    return {
      kind: error.kind,
      message: error.message,
      cooldownMs: error.cooldownMs,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  const classified = classifyLiveChatError(message)
  return {
    kind: classified.kind,
    message,
    cooldownMs: classified.cooldownMs,
  }
}

/** Coordinates eligible live chat accounts across providers with quota sharing and failover. */
export class LiveChatAccountPool {
  private readonly cooldowns = new Map<AgentId, LiveChatAccountCooldown>()
  private readonly now: () => number

  constructor(
    private readonly registry: LiveChatProviderRegistry,
    options?: { now?: () => number },
  ) {
    this.now = options?.now ?? (() => Date.now())
  }

  listPool(opts: LiveChatPoolListOptions): LiveChatPoolStatus {
    const now = this.now()
    const rawAccounts: LiveChatAccountInfo[] = []
    for (const provider of this.registry.all()) {
      for (const account of provider.listAccounts(opts.disabledAgents)) {
        const cooldown = this.activeCooldownAt(account.agentId, now)
        if (account.eligible && cooldown) {
          rawAccounts.push({
            ...account,
            eligible: false,
            reason: 'cooldown',
            cooldownUntil: cooldown.until,
          })
        } else {
          rawAccounts.push({
            ...account,
            cooldownUntil: cooldown ? cooldown.until : null,
          })
        }
      }
    }

    const orderMap = orderIndexMap(opts.agentOrder)
    const accounts = rawAccounts
      .map((account, index) => ({ account, index }))
      .sort((a, b) => {
        const aOrder = orderMap.get(a.account.agentId) ?? Number.MAX_SAFE_INTEGER
        const bOrder = orderMap.get(b.account.agentId) ?? Number.MAX_SAFE_INTEGER
        if (aOrder !== bOrder) return aOrder - bOrder
        return a.index - b.index
      })
      .map((item) => item.account)

    return {
      enabled: opts.enabled,
      available: opts.enabled && accounts.some((account) => account.eligible),
      activeAccountId: opts.activeAccountId ?? null,
      activeSessionId: opts.activeSessionId ?? null,
      accounts,
    }
  }

  selectCandidates(opts: LiveChatSelectOptions): LiveChatAccountInfo[] {
    const excluded = new Set(opts.excludeAccountIds ?? [])
    const pool = this.listPool({
      enabled: true,
      disabledAgents: opts.disabledAgents,
      agentOrder: opts.agentOrder,
    })
    const eligible = pool.accounts.filter(
      (account) => account.eligible && !excluded.has(account.agentId),
    )
    const orderMap = orderIndexMap(opts.agentOrder)

    return eligible
      .map((account, index) => ({ account, index }))
      .sort((a, b) => {
        if (opts.preferredAccountId) {
          const aPref = a.account.agentId === opts.preferredAccountId
          const bPref = b.account.agentId === opts.preferredAccountId
          if (aPref !== bPref) return aPref ? -1 : 1
        }

        const aExhausted = isQuotaExhausted(a.account)
        const bExhausted = isQuotaExhausted(b.account)
        if (aExhausted !== bExhausted) return aExhausted ? 1 : -1

        const aRem = a.account.remainingPercent
        const bRem = b.account.remainingPercent
        if (
          typeof aRem === 'number' &&
          typeof bRem === 'number' &&
          Math.abs(aRem - bRem) >= QUOTA_PREFERENCE_DIFF
        ) {
          return bRem - aRem
        }

        const aOrder = orderMap.get(a.account.agentId) ?? Number.MAX_SAFE_INTEGER
        const bOrder = orderMap.get(b.account.agentId) ?? Number.MAX_SAFE_INTEGER
        if (aOrder !== bOrder) return aOrder - bOrder
        return a.index - b.index
      })
      .map((item) => item.account)
  }

  markFailed(
    accountId: AgentId,
    error: { kind: LiveChatErrorKind; message: string; cooldownMs?: number },
  ): void {
    const duration = error.cooldownMs ?? defaultLiveChatCooldownMs(error.kind)
    this.cooldowns.set(accountId, {
      until: this.now() + Math.max(0, duration),
      reason: error.message,
      kind: error.kind,
    })
  }

  clearCooldown(accountId: AgentId): void {
    this.cooldowns.delete(accountId)
  }

  getCooldown(accountId: AgentId): LiveChatAccountCooldown | null {
    return this.activeCooldownAt(accountId, this.now())
  }

  async acquireAndStart(opts: LiveChatAcquireOptions): Promise<LiveChatAcquireResult> {
    const candidates = this.selectCandidates({
      disabledAgents: opts.disabledAgents,
      agentOrder: opts.agentOrder,
      preferredAccountId: opts.preferredAccountId,
      excludeAccountIds: opts.excludeAccountIds,
    })
    if (candidates.length === 0) {
      throw new HostError('agent_unavailable', 'No eligible account is available for live chat.')
    }

    let switchedFrom: LiveChatSwitchNotice | null = null
    let lastError: unknown = null

    for (const candidate of candidates) {
      const provider = this.registry.get(candidate.providerId)
      if (!provider) continue
      try {
        const session = await provider.startSession({
          accountId: candidate.agentId,
          cwd: opts.cwd,
          voice: opts.voice,
          model: opts.model,
          systemPrompt: opts.systemPrompt,
          initialItems: opts.initialItems,
          offerSdp: opts.offerSdp,
          voiceSessionId: opts.voiceSessionId,
        })
        return { session, account: candidate, switchedFrom }
      } catch (error) {
        const details = errorDetails(error)
        this.markFailed(candidate.agentId, details)
        if (!switchedFrom) {
          switchedFrom = { accountId: candidate.agentId, reason: details.message }
        }
        lastError = error
      }
    }

    const message =
      lastError instanceof Error
        ? lastError.message
        : 'All eligible live chat accounts failed to start.'
    throw new HostError('agent_unavailable', message)
  }

  private activeCooldownAt(accountId: AgentId, now: number): LiveChatAccountCooldown | null {
    const entry = this.cooldowns.get(accountId)
    if (!entry) return null
    if (entry.until <= now) {
      this.cooldowns.delete(accountId)
      return null
    }
    return entry
  }
}
