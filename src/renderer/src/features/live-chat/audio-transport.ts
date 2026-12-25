// WebRTC + microphone audio transport for Live Chat (extensible to pcm-stream).

import type { LiveChatMicGateStatus } from '@shared/live-chat-ipc'
import type { LiveChatTransportKind } from '@shared/live-chat'

export type LiveChatAudioErrorCode = 'mic-denied' | 'mic-unavailable' | 'webrtc-failed'

export class LiveChatAudioError extends Error {
  readonly code: LiveChatAudioErrorCode
  readonly status?: LiveChatMicGateStatus | string

  constructor(code: LiveChatAudioErrorCode, message: string, status?: string) {
    super(message)
    this.name = 'LiveChatAudioError'
    this.code = code
    this.status = status
  }
}

export interface LiveChatAudioLevels {
  input: number
  output: number
}

export interface LiveChatAudioTransportOptions {
  onLevels?: (levels: LiveChatAudioLevels) => void
  onConnectionLost?: (reason: string) => void
}

const ICE_GATHER_TIMEOUT_MS = 1500
const DISCONNECT_GRACE_MS = 4000
const LEVEL_SAMPLE_INTERVAL_MS = 60

function computeRmsLevel(analyser: AnalyserNode | null, buffer: Float32Array<ArrayBuffer>): number {
  if (!analyser) return 0
  analyser.getFloatTimeDomainData(buffer)
  let sum = 0
  for (let i = 0; i < buffer.length; i++) {
    const sample = buffer[i] ?? 0
    sum += sample * sample
  }
  const rms = Math.sqrt(sum / buffer.length)
  // Scale typical speech RMS (~0.02..0.22) smoothly into 0..1.
  return Math.min(1, Math.max(0, rms * 4.8))
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onChange)
  })
}

/**
 * Manages microphone capture, desktop mic-gate IPC, WebRTC audio negotiation, remote playback,
 * and lightweight input/output voice activity metering.
 */
export class LiveChatAudioTransport {
  readonly kind: LiveChatTransportKind = 'webrtc'

  private readonly onLevels?: (levels: LiveChatAudioLevels) => void
  private readonly onConnectionLost?: (reason: string) => void

  private pc: RTCPeerConnection | null = null
  private localStream: MediaStream | null = null
  private remoteStream: MediaStream | null = null
  private audioEl: HTMLAudioElement | null = null
  private audioCtx: AudioContext | null = null
  private inputAnalyser: AnalyserNode | null = null
  private outputAnalyser: AnalyserNode | null = null
  private inputSource: MediaStreamAudioSourceNode | null = null
  private outputSource: MediaStreamAudioSourceNode | null = null
  private levelBuf: Float32Array<ArrayBuffer> | null = null
  private rafId: number | null = null
  private lastLevelTick = 0
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null
  private connectionLostFired = false
  private muted = false
  private micGateOpen = false

  constructor(options: LiveChatAudioTransportOptions = {}) {
    this.onLevels = options.onLevels
    this.onConnectionLost = options.onConnectionLost
  }

  /** Acquires (or reuses) the mic stream, builds an RTCPeerConnection, and returns the SDP offer. */
  async prepareWebRtcOffer(reuseStream = false): Promise<string> {
    if (!reuseStream || !this.hasLiveMicStream()) {
      await this.acquireMicStream()
    }

    const stream = this.localStream
    if (!stream) {
      throw new LiveChatAudioError('mic-unavailable', 'Microphone stream is unavailable')
    }

    // Close any prior peer connection without stopping the reused microphone tracks.
    this.closePeerOnly()

    if (typeof RTCPeerConnection === 'undefined') {
      throw new LiveChatAudioError('webrtc-failed', 'WebRTC is not supported in this environment')
    }

    const pc = new RTCPeerConnection()
    this.pc = pc
    this.connectionLostFired = false

    for (const track of stream.getAudioTracks()) {
      track.enabled = !this.muted
      pc.addTrack(track, stream)
    }

    pc.ontrack = (event) => {
      if (this.pc !== pc) return
      const remote = event.streams[0] ?? new MediaStream([event.track])
      this.attachRemoteStream(remote)
    }

    const handleStateChange = () => {
      if (this.pc !== pc || this.connectionLostFired) return
      const conn = pc.connectionState
      const ice = pc.iceConnectionState
      if (conn === 'failed' || ice === 'failed') {
        this.clearDisconnectTimer()
        this.connectionLostFired = true
        this.onConnectionLost?.('WebRTC connection failed')
        return
      }
      if (conn === 'disconnected' || ice === 'disconnected') {
        if (this.disconnectTimer === null) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = null
            if (this.pc !== pc || this.connectionLostFired) return
            if (
              pc.connectionState === 'disconnected' ||
              pc.connectionState === 'failed' ||
              pc.iceConnectionState === 'disconnected' ||
              pc.iceConnectionState === 'failed'
            ) {
              this.connectionLostFired = true
              this.onConnectionLost?.('WebRTC connection lost')
            }
          }, DISCONNECT_GRACE_MS)
        }
        return
      }
      if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        this.clearDisconnectTimer()
      }
    }

    pc.addEventListener('connectionstatechange', handleStateChange)
    pc.addEventListener('iceconnectionstatechange', handleStateChange)

    const offer = await pc.createOffer({ offerToReceiveAudio: true })
    await pc.setLocalDescription(offer)
    await waitForIceGathering(pc, ICE_GATHER_TIMEOUT_MS)

    const sdp = pc.localDescription?.sdp
    if (!sdp) {
      throw new LiveChatAudioError('webrtc-failed', 'Could not generate WebRTC SDP offer')
    }

    this.ensureMetering()
    return sdp
  }

  /** Applies the remote SDP answer returned by the live chat backend. */
  async applyWebRtcAnswer(answerSdp: string): Promise<void> {
    if (!this.pc) {
      throw new LiveChatAudioError('webrtc-failed', 'No active WebRTC peer connection')
    }
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp })
  }

  /** Mutes or unmutes outgoing microphone audio tracks immediately. */
  setMuted(muted: boolean): void {
    this.muted = muted
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !muted
      }
    }
  }

  /** Idempotently releases peer connection, playback, metering, mic tracks, and desktop mic gate. */
  async dispose(): Promise<void> {
    this.clearDisconnectTimer()
    this.stopMetering()
    this.detachRemoteAudio()
    this.closePeerOnly()
    this.stopLocalStream()
    this.onLevels?.({ input: 0, output: 0 })
    await this.releaseMicGate()
  }

  private hasLiveMicStream(): boolean {
    if (!this.localStream) return false
    return this.localStream.getAudioTracks().some((track) => track.readyState === 'live')
  }

  private async acquireMicStream(): Promise<void> {
    const liveChatApi = typeof window !== 'undefined' ? window.kettu?.liveChat : undefined
    if (liveChatApi) {
      const gate = await liveChatApi.setMicGate(true)
      if (!gate.granted) {
        throw new LiveChatAudioError(
          'mic-denied',
          `Microphone permission ${gate.status}`,
          gate.status,
        )
      }
      this.micGateOpen = true
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      await this.releaseMicGate()
      throw new LiveChatAudioError('mic-unavailable', 'Microphone capture is not available')
    }

    this.stopLocalStream()

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      for (const track of stream.getAudioTracks()) {
        track.enabled = !this.muted
      }
      this.localStream = stream
      this.reconnectInputAnalyser()
    } catch (error) {
      await this.releaseMicGate()
      const name = error instanceof Error ? error.name : ''
      if (
        name === 'NotAllowedError' ||
        name === 'PermissionDeniedError' ||
        name === 'SecurityError'
      ) {
        throw new LiveChatAudioError('mic-denied', 'Microphone permission denied', 'denied')
      }
      throw new LiveChatAudioError(
        'mic-unavailable',
        error instanceof Error ? error.message : 'Could not access microphone',
      )
    }
  }

  private attachRemoteStream(stream: MediaStream): void {
    this.remoteStream = stream
    if (typeof document !== 'undefined') {
      if (!this.audioEl) {
        const audio = document.createElement('audio')
        audio.autoplay = true
        audio.setAttribute('playsinline', '')
        this.audioEl = audio
      }
      // Strict CSP: always attach MediaStream via srcObject, never blob: URLs.
      this.audioEl.srcObject = stream
      void this.audioEl.play().catch(() => undefined)
    }
    this.reconnectOutputAnalyser()
  }

  private detachRemoteAudio(): void {
    if (this.audioEl) {
      try {
        this.audioEl.pause()
      } catch {
        // Ignore playback errors during teardown.
      }
      this.audioEl.srcObject = null
      this.audioEl = null
    }
    this.remoteStream = null
    this.disconnectOutputAnalyser()
  }

  private closePeerOnly(): void {
    this.clearDisconnectTimer()
    const pc = this.pc
    this.pc = null
    if (!pc) return
    pc.ontrack = null
    try {
      pc.close()
    } catch {
      // Ignore close errors.
    }
  }

  private stopLocalStream(): void {
    this.disconnectInputAnalyser()
    const stream = this.localStream
    this.localStream = null
    if (!stream) return
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        // Ignore stop errors.
      }
    }
  }

  private async releaseMicGate(): Promise<void> {
    const liveChatApi = typeof window !== 'undefined' ? window.kettu?.liveChat : undefined
    if (!this.micGateOpen || !liveChatApi) {
      this.micGateOpen = false
      return
    }
    this.micGateOpen = false
    await liveChatApi.setMicGate(false).catch(() => undefined)
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer !== null) {
      clearTimeout(this.disconnectTimer)
      this.disconnectTimer = null
    }
  }

  private ensureMetering(): void {
    if (!this.onLevels || typeof window === 'undefined' || typeof AudioContext === 'undefined') {
      return
    }
    if (!this.audioCtx) {
      try {
        this.audioCtx = new AudioContext()
        this.levelBuf = new Float32Array(new ArrayBuffer(256 * Float32Array.BYTES_PER_ELEMENT))
      } catch {
        return
      }
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => undefined)
    }
    this.reconnectInputAnalyser()
    this.reconnectOutputAnalyser()
    if (this.rafId === null) {
      this.lastLevelTick = 0
      const step = (now: number) => {
        if (!this.audioCtx || !this.levelBuf) {
          this.rafId = null
          return
        }
        if (now - this.lastLevelTick >= LEVEL_SAMPLE_INTERVAL_MS) {
          this.lastLevelTick = now
          const input = this.muted ? 0 : computeRmsLevel(this.inputAnalyser, this.levelBuf)
          const output = computeRmsLevel(this.outputAnalyser, this.levelBuf)
          this.onLevels?.({ input, output })
        }
        this.rafId = window.requestAnimationFrame(step)
      }
      this.rafId = window.requestAnimationFrame(step)
    }
  }

  private reconnectInputAnalyser(): void {
    this.disconnectInputAnalyser()
    if (!this.audioCtx || !this.localStream) return
    try {
      const source = this.audioCtx.createMediaStreamSource(this.localStream)
      const analyser = this.audioCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      this.inputSource = source
      this.inputAnalyser = analyser
    } catch {
      this.disconnectInputAnalyser()
    }
  }

  private disconnectInputAnalyser(): void {
    try {
      this.inputSource?.disconnect()
    } catch {
      // Ignore disconnect errors.
    }
    this.inputSource = null
    this.inputAnalyser = null
  }

  private reconnectOutputAnalyser(): void {
    this.disconnectOutputAnalyser()
    if (!this.audioCtx || !this.remoteStream) return
    try {
      const source = this.audioCtx.createMediaStreamSource(this.remoteStream)
      const analyser = this.audioCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      this.outputSource = source
      this.outputAnalyser = analyser
    } catch {
      this.disconnectOutputAnalyser()
    }
  }

  private disconnectOutputAnalyser(): void {
    try {
      this.outputSource?.disconnect()
    } catch {
      // Ignore disconnect errors.
    }
    this.outputSource = null
    this.outputAnalyser = null
  }

  private stopMetering(): void {
    if (this.rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.disconnectInputAnalyser()
    this.disconnectOutputAnalyser()
    const ctx = this.audioCtx
    this.audioCtx = null
    this.levelBuf = null
    if (ctx) {
      void ctx.close().catch(() => undefined)
    }
  }
}
