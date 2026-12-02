"use client"

// WebRTC peer connection manager for 1:1 audio/video calls.
// Signaling is relayed through the Socket.IO realtime server (socket-server.js)
// using the user's personal room (`user:<id>`). The legacy mini-service under
// mini-services/ is NOT used and must not be started.

export type CallType = "audio" | "video"
export type CallRole = "caller" | "callee"

export interface CallParticipant {
  id: string
  name: string
  avatarUrl?: string | null
}

interface IceServers {
  iceServers: RTCIceServer[]
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  // TURN server from env (configured in docker-compose as coturn)
  ...(process.env.NEXT_PUBLIC_TURN_URL
    ? [{
        urls: parseTurnUrl(process.env.NEXT_PUBLIC_TURN_URL),
        username: process.env.NEXT_PUBLIC_TURN_USER,
        credential: process.env.NEXT_PUBLIC_TURN_PASSWORD,
      } as RTCIceServer]
    : []),
]

function parseTurnUrl(raw: string): string {
  if (raw.startsWith("turn://")) return raw.replace("turn://", "turn:")
  if (raw.startsWith("turns://")) return raw.replace("turns://", "turns:")
  if (!raw.startsWith("turn:") && !raw.startsWith("turns:")) return `turn:${raw}`
  return raw
}

/**
 * Fetch runtime ICE/TURN server configuration (including time-limited HMAC
 * credentials when TURN_SECRET is configured on the server), falling back to
 * static STUN defaults if the endpoint is unreachable.
 */
export async function fetchIceServers(): Promise<RTCIceServer[]> {
  try {
    const res = await fetch("/api/webrtc/config", { cache: "no-store" })
    if (res.ok) {
      const data = await res.json().catch(() => null)
      if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
        return data.iceServers
      }
    }
  } catch {
    // Fall back to default STUN list
  }
  return DEFAULT_ICE_SERVERS
}

export class WebRTCManager {
  private pc: RTCPeerConnection | null = null
  private localStream: MediaStream | null = null
  private remoteStream: MediaStream | null = null
  private pendingIce: RTCIceCandidateInit[] = []
  private remoteDescSet = false
  private ended = false
  private started = false
  private socket: any
  private targetUserId: string
  private callType: CallType
  private role: CallRole
  private onRemoteTrack: (stream: MediaStream) => void
  private onStateChange: (state: RTCPeerConnectionState) => void
  private onIceCandidate: (candidate: RTCIceCandidateInit, targetUserId: string) => void

  constructor(opts: {
    socket: any
    targetUserId: string
    callType: CallType
    role: CallRole
    onRemoteTrack: (stream: MediaStream) => void
    onStateChange: (state: RTCPeerConnectionState) => void
    onIceCandidate: (candidate: RTCIceCandidateInit, targetUserId: string) => void
  }) {
    this.socket = opts.socket
    this.targetUserId = opts.targetUserId
    this.callType = opts.callType
    this.role = opts.role
    this.onRemoteTrack = opts.onRemoteTrack
    this.onStateChange = opts.onStateChange
    this.onIceCandidate = opts.onIceCandidate
  }

  async start(): Promise<MediaStream> {
    if (this.ended || this.started) throw new Error("Call has already started or ended")
    this.started = true
    const constraints: MediaStreamConstraints = {
      audio: true,
      video: this.callType === "video" ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    }
    const stream = await navigator.mediaDevices.getUserMedia(constraints)
    // A user can hang up while the permission prompt is open. `end()` cannot
    // stop tracks it has not received yet, so dispose late arrivals here.
    if (this.ended) {
      for (const track of stream.getTracks()) track.stop()
      throw new Error("Call ended while media was being acquired")
    }
    this.localStream = stream

    const iceServers = await fetchIceServers()
    if (this.ended) throw new Error("Call ended while ICE configuration was loading")
    const config: IceServers = { iceServers }
    try {
      this.pc = new RTCPeerConnection(config)
    } catch (error) {
      this.end()
      throw error
    }

    for (const track of this.localStream.getTracks()) {
      this.pc.addTrack(track, this.localStream)
    }

    this.remoteStream = new MediaStream()
    this.pc.ontrack = (e) => {
      if (e.streams && e.streams[0]) {
        this.remoteStream = e.streams[0]
      } else {
        this.remoteStream?.addTrack(e.track)
      }
      this.onRemoteTrack(this.remoteStream!)
    }

    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.onIceCandidate(e.candidate.toJSON(), this.targetUserId)
      }
    }

    this.pc.onconnectionstatechange = () => {
      if (this.pc) this.onStateChange(this.pc.connectionState)
    }

    return this.localStream
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (!this.pc) throw new Error("PC not initialized")
    const offer = await this.pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: this.callType === "video",
    })
    await this.pc.setLocalDescription(offer)
    return offer
  }

  async acceptOffer(offer: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
    if (!this.pc) throw new Error("PC not initialized")
    await this.pc.setRemoteDescription(offer)
    this.remoteDescSet = true
    await this.flushPendingIce()
    const answer = await this.pc.createAnswer()
    await this.pc.setLocalDescription(answer)
    return answer
  }

  async receiveAnswer(answer: RTCSessionDescriptionInit): Promise<void> {
    if (!this.pc) throw new Error("PC not initialized")
    await this.pc.setRemoteDescription(answer)
    this.remoteDescSet = true
    await this.flushPendingIce()
  }

  private async flushPendingIce(): Promise<void> {
    if (!this.pc || !this.pendingIce.length) return
    const queued = this.pendingIce.splice(0)
    for (const c of queued) {
      try {
        await this.pc.addIceCandidate(c)
      } catch {
        // Ignore stale candidates
      }
    }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (!this.pc) throw new Error("PC not initialized")
    if (!this.remoteDescSet) {
      this.pendingIce.push(candidate)
      return
    }
    try {
      await this.pc.addIceCandidate(candidate)
    } catch {
      // Silently ignore late candidates after close
    }
  }

  toggleMute(muted: boolean) {
    if (!this.localStream) return
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !muted
    }
  }

  toggleVideo(enabled: boolean) {
    if (!this.localStream) return
    for (const track of this.localStream.getVideoTracks()) {
      track.enabled = enabled
    }
  }

  end() {
    this.ended = true
    this.pendingIce = []
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop()
      this.localStream = null
    }
    if (this.pc) {
      this.pc.close()
      this.pc = null
    }
    this.remoteStream = null
  }

  getLocalStream() { return this.localStream }
  getRemoteStream() { return this.remoteStream }
}
