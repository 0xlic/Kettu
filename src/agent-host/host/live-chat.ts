// Host wiring helpers for Global Live Chat: manager factory, RPC handlers, and session hooks.

import type { HostEvent, HostMethod } from '@shared/agent-host'
import type { HostSettings } from '@shared/settings'
import type { AgentManager } from '../agents'
import { isCodexConnection } from '../codex/connection'
import { HostError } from '../errors'
import { LiveChatAccountPool } from '../live-chat/account-pool'
import { CodexChatGptLiveProvider } from '../live-chat/codex-provider'
import {
  LiveChatManager,
  type LiveChatSessionContext,
  type LiveChatSessionMessage,
} from '../live-chat/manager'
import { LiveChatProviderRegistry } from '../live-chat/provider'
import type { Handlers } from '../rpc'
import type { SessionManager } from '../sessions'

const CONTEXT_HISTORY_TURNS = 8

type LiveChatMethod = Extract<HostMethod, `liveChat.${string}`>

export interface HostLiveChatDeps {
  agents: AgentManager
  sessions: SessionManager
  getSettings(): HostSettings
  defaultCwd(): string
  broadcast(event: HostEvent): void
  log(level: 'info' | 'warn' | 'error', message: string): void
}

async function readSessionContext(
  deps: Pick<HostLiveChatDeps, 'agents' | 'sessions' | 'defaultCwd'>,
  sessionId: string,
): Promise<LiveChatSessionContext | null> {
  if (!deps.sessions.has(sessionId)) return null
  const summary = deps.sessions.summary(sessionId)
  const cwd = deps.sessions.sessionFolder(sessionId) ?? summary.projectPath ?? deps.defaultCwd()
  const recentMessages: LiveChatSessionMessage[] = []
  const page = await deps.sessions
    .historyTurnPage(sessionId, undefined, CONTEXT_HISTORY_TURNS, false)
    .catch(() => null)
  if (page) {
    for (const turn of page.turns) {
      const userText = turn.user.trim()
      if (userText) recentMessages.push({ role: 'user', text: userText })
      const assistantText = (turn.reply ?? turn.assistant).trim()
      if (assistantText) recentMessages.push({ role: 'assistant', text: assistantText })
    }
  }
  return {
    sessionId,
    title: summary.title ?? '',
    cwd,
    agentId: summary.agentId,
    agentName: deps.agents.name(summary.agentId),
    recentMessages,
  }
}

/** Creates the host's LiveChatManager wired to Codex ChatGPT accounts and Kettu sessions. */
export function createHostLiveChatManager(deps: HostLiveChatDeps): LiveChatManager {
  const registry = new LiveChatProviderRegistry()
  registry.register(
    new CodexChatGptLiveProvider({
      listAgentStatuses: () => deps.agents.statuses(),
      ensureCodexRealtime: async (agentId) => {
        const runtime = await deps.agents.ensureReady(agentId)
        if (!isCodexConnection(runtime.connection)) {
          throw new HostError(
            'agent_unavailable',
            `Agent "${agentId}" does not support Codex realtime live chat.`,
          )
        }
        return runtime.connection.realtime
      },
      defaultCwd: deps.defaultCwd,
    }),
  )
  const pool = new LiveChatAccountPool(registry)
  return new LiveChatManager(registry, pool, {
    getSettings: () => {
      const settings = deps.getSettings()
      return {
        liveChat: settings.liveChat !== false,
        liveChatDisabledAgents: settings.liveChatDisabledAgents ?? [],
        liveChatVoice: settings.liveChatVoice ?? '',
        agentOrder: settings.agentOrder ?? [],
      }
    },
    getSessionContext: (sessionId) => readSessionContext(deps, sessionId),
    dispatchToSession: async (sessionId, prompt) => {
      if (!deps.sessions.has(sessionId)) {
        return { dispatched: false, error: `Session "${sessionId}" not found.` }
      }
      try {
        deps.sessions.assertUserWritable(sessionId)
        await deps.sessions.queue(sessionId, [{ type: 'text', text: prompt }])
        return { dispatched: true }
      } catch (error) {
        return {
          dispatched: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    emit: (event) => deps.broadcast(event),
    log: (level, msg, data) => {
      const suffix = data ? ` ${JSON.stringify(data)}` : ''
      deps.log(level, `[liveChat] ${msg}${suffix}`)
    },
  })
}

/** Routes relevant session attention updates into an active live chat call for that session. */
export function notifyLiveChatAttention(
  liveChat: LiveChatManager,
  sessions: SessionManager,
  sessionId: string,
  kind: string,
  body: string,
): void {
  if (!liveChat.isActiveFor(sessionId)) return
  if (kind === 'turn-ended') {
    void sessions
      .lastReply(sessionId)
      .then((reply) => liveChat.notifySessionTurnCompleted(sessionId, reply ?? body))
      .catch(() => liveChat.notifySessionTurnCompleted(sessionId, body))
    return
  }
  if (kind === 'permission') {
    liveChat.notifySessionApprovalNeeded(sessionId, body)
    return
  }
  if (kind === 'error') {
    liveChat.notifySessionError(sessionId, body)
  }
}

/** Returns the 8 `liveChat.*` PortHub RPC handlers bound to `manager`. */
export function liveChatHandlers(manager: LiveChatManager): Pick<Handlers, LiveChatMethod> {
  return {
    'liveChat.status': () => manager.status(),
    'liveChat.voices': (params) => manager.voices(params),
    'liveChat.start': (params) => manager.start(params),
    'liveChat.stop': (params) => manager.stop(params),
    'liveChat.switchAccount': (params) => manager.switchAccount(params),
    'liveChat.sendText': (params) => manager.sendText(params),
    'liveChat.sendAudio': (params) => manager.sendAudio(params),
    'liveChat.dispatch': (params) => manager.dispatch(params),
  }
}
