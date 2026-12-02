"use client"

/**
 * JaraMynahAvatar — optional photoreal realtime avatar from a Mynah sidecar.
 *
 * Behaviour:
 * - If Mynah is not enabled for this deployment, this component is not used at
 *   all: callers keep rendering `JaraHumanAvatar` exactly as before.
 * - When enabled it opens one Mynah WebRTC session, composites the stream (green
 *   screen keyed out when a chroma key is reported) into a canvas, and plays the
 *   Mynah voice track only when `audio="mynah"`.
 * - In `audio="jara"` (default) mode Mynah's audio is muted and Jara's governed
 *   TTS remains the only voice — this prevents double speech.
 * - Any failure (unreachable server, 429/503 capacity, no WebGL) reports a
 *   labelled fallback and the caller renders the built-in 3D avatar instead. It
 *   never shows a black box or pretends to be connected.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { JaraMynahClient, createJaraChromaKey, type JaraChromaHandle, type JaraMynahError } from "@/lib/jara-mynah-client"

export type JaraMynahAvatarStatus = "connecting" | "live" | "fallback"

export interface JaraMynahAvatarProps {
  /** Browser-facing cored origin, from the public config. */
  endpoint: string
  slug: string
  /** Public token, or a ticket from /api/jara/mynah/session. */
  token?: string
  /** Mute Mynah audio (Jara voice stays authoritative). */
  muteRemoteAudio: boolean
  chroma: { keyColor: string; similarity: number; smoothness: number; spill: number }
  backgroundUrl?: string | null
  /** Request the visitor microphone. Off unless the owner enabled it. */
  requestMic?: boolean
  className?: string
  onStatus: (status: JaraMynahAvatarStatus, detail?: string) => void
  onSubtitle?: (text: string, start: boolean) => void
  onUserTranscript?: (text: string) => void
  /** Exposes the live client so the parent can drive ask()/say(). */
  onClient?: (client: JaraMynahClient | null) => void
}

export function JaraMynahAvatar({
  endpoint,
  slug,
  token,
  muteRemoteAudio,
  chroma,
  backgroundUrl,
  requestMic = false,
  className,
  onStatus,
  onSubtitle,
  onUserTranscript,
  onClient,
}: JaraMynahAvatarProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const clientRef = useRef<JaraMynahClient | null>(null)
  const keyerRef = useRef<JaraChromaHandle | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [chromaActive, setChromaActive] = useState(false)
  const [fatal, setFatal] = useState<JaraMynahError | null>(null)

  const connect = useCallback(async () => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas) return

    onStatus("connecting")
    const client = new JaraMynahClient({
      endpoint,
      slug,
      token,
      mic: requestMic,
      onStream: (stream) => {
        if (video.srcObject !== stream) {
          video.srcObject = stream
          video.muted = muteRemoteAudio
          void video.play().catch(() => {
            /* autoplay policy: the user gesture that opened the call covers this */
          })
        }
        // Mynah workers render on a green screen. If WebGL is present we key it
        // out; otherwise the raw video is shown rather than a blank canvas.
        if (!keyerRef.current) {
          const handle = createJaraChromaKey(canvas, video, backgroundUrl ?? null, {
            keyColor: chroma.keyColor,
            similarity: chroma.similarity,
            smoothness: chroma.smoothness,
            spill: chroma.spill,
          })
          if (handle) {
            keyerRef.current = handle
            setChromaActive(true)
          }
        }
        // Only play Mynah's own voice track when Mynah owns speech.
        if (!muteRemoteAudio && audioRef.current) {
          audioRef.current.srcObject = stream
          void audioRef.current.play().catch(() => {})
        }
        onStatus("live")
      },
      onState: (state) => {
        if (state === "error") return // onError carries the reason
        if (state === "connected") onStatus("live")
        if (state === "idle") onStatus("fallback", "Mynah session ended")
      },
      onSubtitle,
      onUserTranscript,
      onError: (error) => {
        if (error.kind === "mic") {
          onStatus("connecting", error.message) // degraded, not fatal
          return
        }
        setFatal(error)
        onStatus("fallback", `${error.title}: ${error.message}`)
      },
    })
    clientRef.current = client
    onClient?.(client)
    try {
      await client.connect()
    } catch {
      // onError already reported the specific cause.
    }
  }, [endpoint, slug, token, requestMic, muteRemoteAudio, chroma, backgroundUrl, onStatus, onSubtitle, onUserTranscript, onClient])

  useEffect(() => {
    void connect()
    return () => {
      onClient?.(null)
      clientRef.current?.disconnect()
      clientRef.current = null
      keyerRef.current?.stop()
      keyerRef.current = null
      setChromaActive(false)
    }
    // Reconnect only when the session inputs change; the callbacks are stable
    // enough for this component's lifetime and are held in refs by the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, slug, token, requestMic, muteRemoteAudio])

  if (fatal) {
    return (
      <div
        data-testid="jara-mynah-fallback"
        data-renderer-status="fallback"
        className={`flex flex-col items-center justify-center rounded-2xl border border-amber-400/30 bg-zinc-900/80 px-4 text-center ${className ?? ""}`}
      >
        <div className="text-amber-300 text-xs font-semibold uppercase tracking-wide">Mynah avatar unavailable</div>
        <p className="mt-2 text-[11px] leading-snug text-zinc-300">
          {fatal.title}. Falling back to the built-in 3D avatar — no remote picture is being shown.
        </p>
      </div>
    )
  }

  return (
    <div
      data-testid="jara-mynah-avatar"
      data-renderer-status="mynah"
      className={`relative rounded-2xl overflow-hidden bg-gradient-to-b from-zinc-800 via-zinc-900 to-black ${className ?? ""}`}
    >
      {/* The video is a texture source only when chroma keying is active. */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={muteRemoteAudio}
        className={chromaActive ? "absolute h-px w-px opacity-0 pointer-events-none" : "h-full w-full object-contain"}
      />
      <canvas ref={canvasRef} className={chromaActive ? "h-full w-full block" : "hidden"} />
      {!muteRemoteAudio && <audio ref={audioRef} autoPlay />}
      <div className="absolute left-1/2 top-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/55 px-2.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.18em] text-emerald-300 border border-emerald-400/30">
        Jara · AI Assistant
      </div>
    </div>
  )
}

export default JaraMynahAvatar
