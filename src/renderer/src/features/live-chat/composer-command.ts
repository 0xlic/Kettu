// Local slash-command interceptor for `/chat` (and combined local draft check for Composer).

import type { TFunction } from 'i18next'
import { isLiveChatCommand, parseLiveChatCommand } from '@shared/live-chat'
import { toast } from '@renderer/components/ui/toast'
import { isSwarmBoardCommand } from '@renderer/features/swarm/swarm-model'
import { useLiveChatStore } from '@renderer/stores/live-chat'

/** Runs `/chat`, `/chat <topic>`, or `/chat stop` locally without sending it to the agent. */
export function runLiveChatSlashCommand(sessionId: string, text: string): boolean {
  const command = parseLiveChatCommand(text)
  if (!command) return false

  const store = useLiveChatStore.getState()
  if (command.kind === 'stop') {
    void store.stop()
    return true
  }

  if (
    store.sessionId === sessionId &&
    store.state !== 'idle' &&
    store.state !== 'error' &&
    !command.topic
  ) {
    if (!store.expanded) store.toggleExpanded()
    return true
  }

  void store.start(sessionId, command.topic || undefined)
  return true
}

/** True when the draft text is a local-only slash command handled directly by Kettu. */
export function isLocalSlashCommand(text: string): boolean {
  return isLiveChatCommand(text) || isSwarmBoardCommand(text)
}

/** Intercepts `/chat` and `/swarm board` before Composer submits text to the model. */
export function tryLocalSlashCommand(
  sessionId: string,
  raw: string,
  take: () => void,
  swarmPaneAvailable: boolean,
  swarm: { hasSwarm: boolean; openSwarmPane: () => void },
  t: TFunction<'composer'>,
): boolean {
  if (isLiveChatCommand(raw)) {
    take()
    return runLiveChatSlashCommand(sessionId, raw)
  }
  if (!swarmPaneAvailable || !isSwarmBoardCommand(raw)) return false
  if (!swarm.hasSwarm) {
    toast(t('slash.swarmBoardEmpty'), undefined, { tone: 'info' })
    return true
  }
  take()
  swarm.openSwarmPane()
  toast(t('slash.swarmBoardOpened'), undefined, { tone: 'info' })
  return true
}
