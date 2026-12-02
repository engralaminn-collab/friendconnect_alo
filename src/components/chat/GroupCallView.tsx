"use client"

/**
 * Group-call overlay — real LiveKit SFU session.
 *
 * The previous implementation requested a room token and rendered a static
 * "Room Token Ready" screen: the client never connected, never published or
 * received media. It also called two wrong endpoints ({action} missing;
 * /api/livekit/token only supports GET) so the flow failed before connecting.
 *
 * This implementation:
 *   1. Creates/joins the conversation room via POST /api/calls/group
 *      ({ action: "start" }) — same endpoint the backend exposes for this.
 *   2. Connects with livekit-client, publishes the local microphone (and
 *      camera for video calls), and subscribes to remote participants.
 *   3. Renders remote video tracks as tiles and remote audio as hidden
 *      <audio> elements. Participants whose metadata carries `{ isAI: true }`
 *      (minted for Jara) are labelled "Jara · AI Assistant" for every viewer.
 *   4. Mounts <JaraCallStage>, which brings Jara into the room as a real
 *      publishing participant when she is enabled and a member of this
 *      conversation — visible and audible to everyone in the call.
 *
 * Honest degradation: when the SFU is not configured (503) or authorization
 * fails, the overlay says so and never simulates a connected call.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Users, Mic, MicOff, Video, VideoOff, PhoneOff, AlertCircle, RefreshCw, Loader2, Sparkles,
} from "lucide-react"
import { toast } from "sonner"
import { JaraCallStage } from "./JaraCallStage"

type CallStatus = "joining" | "ready" | "unconfigured" | "error"

interface RemoteTileInfo {
  identity: string
  name: string
  isAI: boolean
  hasVideo: boolean
  hasAudio: boolean
}

function participantIsAI(p: { metadata?: string }): boolean {
  if (!p.metadata) return false
  try {
    return (JSON.parse(p.metadata) as { isAI?: boolean }).isAI === true
  } catch {
    return false
  }
}

export function GroupCallView({
  conversationId,
  conversationTitle,
  callType,
  onClose,
  socket,
}: {
  conversationId: string
  conversationTitle: string
  callType: "audio" | "video"
  onClose: () => void
  socket?: any
}) {
  const [status, setStatus] = useState<CallStatus>("joining")
  const [message, setMessage] = useState("Requesting group call room…")
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(callType === "video")
  const [tiles, setTiles] = useState<RemoteTileInfo[]>([])
  const [roomName, setRoomName] = useState<string | null>(null)
  const [audioBlocked, setAudioBlocked] = useState(false)

  const roomRef = useRef<any>(null)
  const videoHostRef = useRef<HTMLDivElement>(null)
  const audioHostRef = useRef<HTMLDivElement>(null)
  const videoElementsRef = useRef<Map<string, HTMLElement>>(new Map())
  const mediaElementsRef = useRef<Map<string, HTMLMediaElement>>(new Map())
  const mountedRef = useRef(true)
  const joinGenerationRef = useRef(0)
  const joinAbortRef = useRef<AbortController | null>(null)

  const cleanupRoom = useCallback(async () => {
    mountedRef.current = false
    joinGenerationRef.current += 1
    joinAbortRef.current?.abort()
    joinAbortRef.current = null
    const room = roomRef.current
    roomRef.current = null
    // Drop all attached media elements
    for (const el of videoElementsRef.current.values()) el.remove()
    videoElementsRef.current.clear()
    for (const el of mediaElementsRef.current.values()) el.remove()
    mediaElementsRef.current.clear()
    if (room) {
      try {
        room.removeAllListeners?.()
      } catch {
        /* best effort */
      }
      try {
        await room.disconnect?.()
      } catch {
        /* already disconnected */
      }
    }
  }, [])

  const syncTiles = useCallback(() => {
    const room = roomRef.current
    if (!room) return
    const next: RemoteTileInfo[] = []
    for (const p of room.remoteParticipants?.values?.() ?? []) {
      let hasVideo = false
      let hasAudio = false
      for (const pub of p.trackPublications?.values?.() ?? []) {
        if (!pub.track || !pub.isSubscribed) continue
        if (pub.kind === "video" && pub.trackName === "jara-video") { hasVideo = true; continue }
        if (pub.kind === "video") hasVideo = true
        if (pub.kind === "audio") hasAudio = true
      }
      next.push({ identity: p.identity, name: p.name || p.identity, isAI: participantIsAI(p), hasVideo, hasAudio })
    }
    if (mountedRef.current) setTiles(next)
  }, [])

  const join = useCallback(async () => {
    // Invalidate old retries and permission requests; a late response must not
    // open a room or publish a microphone after the user leaves.
    const generation = ++joinGenerationRef.current
    joinAbortRef.current?.abort()
    const controller = new AbortController()
    joinAbortRef.current = controller
    const isCurrent = () => mountedRef.current && generation === joinGenerationRef.current && !controller.signal.aborted
    const previous = roomRef.current
    roomRef.current = null
    if (previous) {
      try { previous.removeAllListeners?.(); await previous.disconnect?.() } catch { /* already gone */ }
    }
    if (!isCurrent()) return
    for (const el of videoElementsRef.current.values()) el.remove()
    videoElementsRef.current.clear()
    for (const el of mediaElementsRef.current.values()) el.remove()
    mediaElementsRef.current.clear()
    setStatus("joining")
    setMessage("Requesting group call room…")
    let createdRoom: any = null
    try {
      const callRes = await fetch("/api/calls/group", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, action: "start" }),
        signal: controller.signal,
      })
      const callBody = await callRes.json().catch(() => ({}))
      if (!isCurrent()) return
      if (callRes.status === 503) {
        setStatus("unconfigured")
        setMessage(
          callBody?.error ||
            "LiveKit media server is not configured on this deployment (set LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET).",
        )
        return
      }
      if (!callRes.ok || !callBody?.token || !callBody?.url) {
        setStatus("error")
        setMessage(callBody?.error || `Unable to join group call (HTTP ${callRes.status})`)
        return
      }
      const { token, url, roomName: rn } = callBody as { token: string; url: string; roomName: string }
      setRoomName(rn)

      const { Room, RoomEvent, Track } = await import("livekit-client")
      if (!isCurrent()) return
      const room = new Room({ adaptiveStream: true, dynacast: true })
      createdRoom = room
      roomRef.current = room

      const attachMedia = (track: any, participant: any) => {
        if (!isCurrent()) return
        const sid = track?.sid ?? `${participant?.identity}:${Math.random().toString(36).slice(2)}`
        if (track.kind === Track.Kind.Video) {
          const el = track.attach() as HTMLVideoElement
          el.autoplay = true
          el.playsInline = true
          el.className = "w-full h-full object-cover bg-black"
          const wrap = document.createElement("div")
          wrap.className =
            "relative rounded-xl overflow-hidden border border-white/15 bg-black h-36 sm:h-44 min-w-[150px] flex-1"
          wrap.dataset.trackSid = sid
          const isAI = participantIsAI(participant)
          const label = document.createElement("span")
          label.className = isAI
            ? "absolute top-1 left-1 right-1 flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded-full bg-emerald-600/90 text-white truncate"
            : "absolute top-1 left-1 right-1 flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded-full bg-black/70 text-white truncate"
          label.textContent = participant?.name || participant?.identity || "participant"
          wrap.appendChild(el)
          wrap.appendChild(label)
          videoHostRef.current?.appendChild(wrap)
          videoElementsRef.current.set(sid, wrap)
        } else if (track.kind === Track.Kind.Audio) {
          const el = track.attach() as HTMLMediaElement
          el.dataset.participantIdentity = String(participant?.identity ?? "")
          el.autoplay = true
          ;(el as HTMLAudioElement).setAttribute?.("playsinline", "true")
          audioHostRef.current?.appendChild(el)
          ;(el as HTMLAudioElement).play?.().catch(() => {
            if (isCurrent()) setAudioBlocked(true)
          })
          mediaElementsRef.current.set(sid, el)
        }
        syncTiles()
      }
      const detachMedia = (track: any) => {
        if (!isCurrent()) return
        const sid = track?.sid
        const v = sid ? videoElementsRef.current.get(sid) : undefined
        if (v) {
          v.remove()
          videoElementsRef.current.delete(sid)
        }
        const a = sid ? mediaElementsRef.current.get(sid) : undefined
        if (a) {
          a.remove()
          mediaElementsRef.current.delete(sid)
        }
        syncTiles()
      }

      room.on(RoomEvent.TrackSubscribed, attachMedia)
      room.on(RoomEvent.TrackUnsubscribed, detachMedia)
      room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (isCurrent()) setAudioBlocked(!room.canPlaybackAudio)
      })
      room.on(RoomEvent.ParticipantConnected, () => { if (isCurrent()) syncTiles() })
      room.on(RoomEvent.ParticipantDisconnected, (p: any) => {
        // Detach everything belonging to this participant
        for (const pub of p?.trackPublications?.values?.() ?? []) {
          if (pub.track) detachMedia(pub.track)
        }
        syncTiles()
      })
      room.on(RoomEvent.Disconnected, () => {
        if (isCurrent()) {
          setStatus("error")
          setMessage("Disconnected from the room")
        }
      })

      await room.connect(url, token, { autoSubscribe: true })
      if (!isCurrent()) {
        await room.disconnect()
        return
      }

      // Publish local media. Failures degrade to listen-only rather than blocking the call.
      try {
        await room.localParticipant.setMicrophoneEnabled(true)
        if (!isCurrent()) {
          await room.localParticipant.setMicrophoneEnabled(false).catch(() => {})
          await room.disconnect()
          return
        }
        setMicOn(true)
      } catch (err) {
        if (!isCurrent()) { await room.disconnect(); return }
        console.warn("[group-call] microphone unavailable", err)
        setMicOn(false)
        toast.warning("Microphone unavailable — you joined listen-only")
      }
      if (callType === "video") {
        try {
          await room.localParticipant.setCameraEnabled(true)
          if (!isCurrent()) {
            await room.localParticipant.setCameraEnabled(false).catch(() => {})
            await room.disconnect()
            return
          }
          setCamOn(true)
        } catch (err) {
          if (!isCurrent()) { await room.disconnect(); return }
          console.warn("[group-call] camera unavailable", err)
          setCamOn(false)
          toast.warning("Camera unavailable — joined with audio only")
        }
      } else {
        setCamOn(false)
      }

      setStatus("ready")
      setMessage("Connected")
      syncTiles()
    } catch (err) {
      if (createdRoom) {
        try { createdRoom.removeAllListeners(); await createdRoom.disconnect() } catch { /* already gone */ }
        if (roomRef.current === createdRoom) roomRef.current = null
      }
      if (!isCurrent()) return
      setStatus("error")
      setMessage(err instanceof Error ? err.message : "Network error joining group call")
    }
  }, [conversationId, callType, syncTiles])

  useEffect(() => {
    mountedRef.current = true
    void join()
    return () => {
      void cleanupRoom()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, callType])

  const toggleMic = useCallback(async () => {
    const room = roomRef.current
    if (!room) return
    const next = !micOn
    try {
      await room.localParticipant.setMicrophoneEnabled(next)
      setMicOn(next)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not toggle microphone")
    }
  }, [micOn])

  const toggleCam = useCallback(async () => {
    const room = roomRef.current
    if (!room) return
    const next = !camOn
    try {
      await room.localParticipant.setCameraEnabled(next)
      setCamOn(next)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not toggle camera")
    }
  }, [camOn])

  const enableAudio = useCallback(async () => {
    try {
      await roomRef.current?.startAudio?.()
      await Promise.all(Array.from(mediaElementsRef.current.values()).map((el) => el.play()))
      setAudioBlocked(false)
    } catch {
      setAudioBlocked(true)
      toast.error("Your browser blocked call audio. Tap Enable call audio and check your device settings.")
    }
  }, [])

  const leave = useCallback(async () => {
    await cleanupRoom()
    onClose()
  }, [cleanupRoom, onClose])

  return (
    <div
      data-testid="group-call-view"
      className="fixed inset-0 z-50 bg-zinc-950/95 text-white flex flex-col items-center p-4 sm:p-6 gap-3 overflow-auto"
    >
      {/* Header */}
      <div className="w-full max-w-3xl flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-emerald-600/20 border border-emerald-500/40 flex items-center justify-center">
            <Users className="w-5 h-5 text-emerald-400" />
          </div>
          <div>
            <div className="font-semibold">{conversationTitle}</div>
            <div className="text-xs text-zinc-400">
              Group {callType} call{roomName ? ` · ${roomName}` : ""}
              {status === "ready" ? ` · ${tiles.length} remote${tiles.length === 1 ? "" : "s"}` : ""}
            </div>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={leave} className="text-zinc-300 hover:text-white">
          Close
        </Button>
      </div>

      {status === "unconfigured" || status === "error" ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center max-w-md gap-4">
          <AlertCircle className="w-12 h-12 text-amber-400" />
          <div className="text-base font-medium">
            {status === "unconfigured" ? "LiveKit SFU Not Configured" : "Group Call Unavailable"}
          </div>
          <p className="text-sm text-zinc-300">{message}</p>
          <Button variant="secondary" size="sm" onClick={join} className="gap-2">
            <RefreshCw className="w-4 h-4" /> Retry
          </Button>
        </div>
      ) : (
        <>
          {/* Jara stage — publishes her avatar + voice into this room */}
          {status === "ready" && <JaraCallStage conversationId={conversationId} socket={socket} />}

          {/* Remote participants */}
          <div className="flex-1 w-full max-w-3xl flex flex-wrap items-start justify-center content-start gap-3 py-1">
            {status === "joining" && (
              <div className="flex flex-col items-center justify-center gap-3 text-zinc-300 pt-16">
                <Loader2 className="w-8 h-8 animate-spin" />
                <p className="text-sm">{message}</p>
              </div>
            )}
            <div ref={videoHostRef} className="contents" />
            {status === "ready" && tiles.length === 0 && (
              <p className="text-xs text-zinc-500 w-full text-center pt-10">
                Waiting for other participants… Jara, if enabled, appears above as an AI participant.
              </p>
            )}
            {status === "ready" && tiles.some((t) => t.isAI) && (
              <p className="text-[10px] text-emerald-400/80 w-full text-center">
                <Sparkles className="inline w-3 h-3" /> “Jara · AI Assistant” is an AI participant. When listening is enabled, call speech may be transcribed by the configured service.
              </p>
            )}
          </div>
          {/* Remote audio elements (hidden) */}
          <div ref={audioHostRef} className="hidden" aria-hidden />
        </>
      )}

      {status === "ready" && audioBlocked && (
        <Button type="button" variant="secondary" size="sm" onClick={enableAudio}>
          Enable call audio
        </Button>
      )}
      {/* Controls */}
      <div className="flex items-center gap-4 pb-1">
        <Button
          variant="secondary"
          size="lg"
          className="rounded-full w-14 h-14 p-0"
          onClick={toggleMic}
          title={micOn ? "Mute" : "Unmute"}
          aria-label={micOn ? "Mute microphone" : "Unmute microphone"}
          disabled={status !== "ready"}
        >
          {micOn ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
        </Button>
        {callType === "video" && (
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full w-14 h-14 p-0"
            onClick={toggleCam}
            title={camOn ? "Camera off" : "Camera on"}
            aria-label={camOn ? "Turn camera off" : "Turn camera on"}
            disabled={status !== "ready"}
          >
            {camOn ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
          </Button>
        )}
        <Button variant="destructive" size="lg" className="rounded-full w-14 h-14 p-0" onClick={leave} title="Leave group call" aria-label="Leave group call">
          <PhoneOff className="w-5 h-5" />
        </Button>
      </div>
    </div>
  )
}
