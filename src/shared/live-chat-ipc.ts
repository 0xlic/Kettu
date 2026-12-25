// Shared IPC contract for the desktop microphone permission gate used by Live Chat.

export type LiveChatMicGateStatus =
  'granted' | 'denied' | 'restricted' | 'not-determined' | 'unsupported'

export interface LiveChatMicGateResult {
  granted: boolean
  status: LiveChatMicGateStatus
}

export interface LiveChatIpcInvokes {
  'liveChat:set-mic-gate': { args: [active: boolean]; result: LiveChatMicGateResult }
}

export interface LiveChatApi {
  setMicGate(active: boolean): Promise<LiveChatMicGateResult>
}

export interface LiveChatPart {
  /** Desktop-only microphone permission gate for Live Chat; absent in web clients. */
  liveChat?: LiveChatApi
}
