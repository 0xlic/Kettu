// Main-process microphone permission gate IPC for Live Chat voice sessions.

import { systemPreferences, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { LiveChatMicGateResult, LiveChatMicGateStatus } from '@shared/live-chat-ipc'
import type { SafeIpcHandle } from './native-plugins/ipc'

const armedWebContents = new Set<number>()
const cleanupByWebContents = new Map<number, () => void>()

const WEBRTC_LIVE_CHAT_POLICY = 'default_public_interface_only'
const WEBRTC_RESTRICTED_POLICY = 'disable_non_proxied_udp'

function setWebRtcPolicy(
  sender: WebContents,
  policy: 'default_public_interface_only' | 'disable_non_proxied_udp',
): void {
  if (sender.isDestroyed()) return
  if (typeof sender.setWebRTCIPHandlingPolicy === 'function') {
    sender.setWebRTCIPHandlingPolicy(policy)
  }
}

export interface LiveChatMicGateDeps {
  platform?: NodeJS.Platform
  getMediaAccessStatus?: (mediaType: 'microphone') => string
  askForMediaAccess?: (mediaType: 'microphone') => Promise<boolean>
}

function toGateStatus(raw: string): LiveChatMicGateStatus {
  if (raw === 'granted' || raw === 'denied' || raw === 'restricted' || raw === 'not-determined') {
    return raw
  }
  return 'unsupported'
}

function disarmWebContents(id: number): void {
  armedWebContents.delete(id)
  const cleanup = cleanupByWebContents.get(id)
  if (cleanup) {
    cleanupByWebContents.delete(id)
    cleanup()
  }
}

function armWebContents(sender: WebContents): void {
  const id = sender.id
  armedWebContents.add(id)
  // Main windows default to `disable_non_proxied_udp` (with WINDOW_PROXY pointing at a blackhole
  // port) to keep artifact frames off direct UDP. While the user's explicit Live Chat call is
  // active, allow WebRTC audio over the default route interface and restore restriction on exit.
  setWebRtcPolicy(sender, WEBRTC_LIVE_CHAT_POLICY)
  if (cleanupByWebContents.has(id)) return

  const onDestroyed = (): void => {
    disarmWebContents(id)
  }
  const onNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
    if (details.isMainFrame && !details.isSameDocument) {
      disarmWebContents(id)
    }
  }

  sender.once('destroyed', onDestroyed)
  sender.on('did-start-navigation', onNavigation)
  cleanupByWebContents.set(id, () => {
    setWebRtcPolicy(sender, WEBRTC_RESTRICTED_POLICY)
    if (!sender.isDestroyed()) {
      sender.removeListener('destroyed', onDestroyed)
      sender.removeListener('did-start-navigation', onNavigation)
    }
  })
}

/** True while at least one renderer window (or `webContentsId`, when given) holds the mic gate. */
export function isLiveChatMicArmed(webContentsId?: number): boolean {
  if (webContentsId !== undefined) return armedWebContents.has(webContentsId)
  return armedWebContents.size > 0
}

/** Clears all armed microphone gates and detaches cleanup listeners (used in tests). */
export function resetLiveChatMicGate(): void {
  for (const id of [...armedWebContents]) disarmWebContents(id)
  for (const id of [...cleanupByWebContents.keys()]) disarmWebContents(id)
}

/** Registers the `liveChat:set-mic-gate` IPC channel through main's trusted IPC gate. */
export function registerLiveChatIpc(handle: SafeIpcHandle, deps?: LiveChatMicGateDeps): void {
  const platform = deps?.platform ?? process.platform
  const getMediaAccessStatus =
    deps?.getMediaAccessStatus ??
    ((mediaType: 'microphone') => systemPreferences.getMediaAccessStatus(mediaType))
  const askForMediaAccess =
    deps?.askForMediaAccess ??
    ((mediaType: 'microphone') => systemPreferences.askForMediaAccess(mediaType))

  handle('liveChat:set-mic-gate', 1, async ({ event }, active): Promise<LiveChatMicGateResult> => {
    if (typeof active !== 'boolean') {
      throw new Error('"liveChat:set-mic-gate" takes a boolean')
    }
    const sender = (event as IpcMainInvokeEvent).sender
    if (!active) {
      disarmWebContents(sender.id)
      return { granted: false, status: 'denied' }
    }
    if (sender.isDestroyed()) {
      disarmWebContents(sender.id)
      return { granted: false, status: 'denied' }
    }
    if (platform === 'darwin') {
      const current = getMediaAccessStatus('microphone')
      if (current === 'not-determined') {
        const allowed = await askForMediaAccess('microphone')
        if (!allowed) {
          disarmWebContents(sender.id)
          return { granted: false, status: 'denied' }
        }
      } else if (current !== 'granted') {
        disarmWebContents(sender.id)
        return { granted: false, status: toGateStatus(current) }
      }
      if (sender.isDestroyed()) {
        disarmWebContents(sender.id)
        return { granted: false, status: 'denied' }
      }
    }
    armWebContents(sender)
    return { granted: true, status: 'granted' }
  })
}
