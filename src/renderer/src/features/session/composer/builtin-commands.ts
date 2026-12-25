import type { TFunction } from 'i18next'
import type { SlashCommand } from '@shared/thread'

const NONE: SlashCommand[] = []

/**
 * Kettu built-in local slash commands (never sent to the underlying model):
 * - `/chat`: start or stop real-time live chat for this session;
 * - `/btw`: ask a side-chat question without interrupting the current turn;
 * - `/swarm board`: open this session's Swarm panel locally.
 */
export function builtinCommands(
  sideChat: boolean,
  t: TFunction<'composer'>,
  options?: { hasSwarm?: boolean; liveChat?: boolean },
): SlashCommand[] {
  const hasSwarm = options?.hasSwarm === true
  const liveChat = options?.liveChat === true
  if (!sideChat && !hasSwarm && !liveChat) return NONE
  const list: SlashCommand[] = []
  if (liveChat) {
    list.push({
      name: 'chat',
      description: t('slash.liveChatDesc'),
      source: { kind: 'kettu' },
    })
  }
  if (hasSwarm) {
    list.push({
      name: 'swarm board',
      description: t('slash.swarmBoardDesc'),
      source: { kind: 'kettu' },
    })
  }
  if (sideChat) {
    list.push({ name: 'btw', description: t('attachments.btw'), source: { kind: 'kettu' } })
  }
  return list
}
