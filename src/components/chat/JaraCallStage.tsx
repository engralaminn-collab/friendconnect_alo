"use client"

/**
 * JaraCallStage — Jara as a real, publishing participant inside a group call.
 *
 * What this does (and does not):
 * - Jara's live WebGL avatar frames are captured from the very canvas being
 *   rendered on screen (`captureStream`) and published into the LiveKit room as
 *   the `jara-video` track. Every authorized participant receives it.
 * - Jara's spoken replies are synthesized by the governed server TTS path and
 *   played through the shared audio bus, which fans the same stream into the
 *   `jara-voice` room track — lip sync, local audio and remote audio are one
 *   and the same stream.
 * - Other participants see "Jara · AI Assistant" (AI badge) via the LiveKit
 *   participant metadata set at token mint time.
 * - If the SFU is unconfigured, calls are disabled, Jara is not a participant
 *   of this conversation, or server TTS is missing, the stage says so
 *   explicitly. It never fakes a connected state.
 * - Browser speechSynthesis is never published (it cannot be captured); when
 *   server TTS is unavailable, replies are shown as text only.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Sparkles, Mic2, Loader2, AlertCircle, Send } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { JaraHumanAvatar } from "@/components/jara/JaraHumanAvatar"
import { publishJaraToRoom, type JaraPublisherHandle, type JaraPublisherState } from "@/lib/jara-media-publisher"
import { attachElementToJaraBus, getJaraAudioBus, jaraOutgoingAudioTrack } from "@/lib/jara-audio-bus"

type JaraStageStatus =
  | "checking"
  | "publishing"
  | "connecting"
  | "off"
  | "unavailable"
  | "disabled"
  | "not_participant"
  | "already"
  | "error"

interface JaraCallStageProps {
  conversationId: string
  /** Shared app socket (for `message:new` fanout). Optional — without it Jara's voice publish falls back to text. */
  socket: any
}

export function JaraCallStage({ conversationId, socket }: JaraCallStageProps) {
  const [stageStatus, setStageStatus] = useState<JaraStageStatus>("checking")
  const [statusDetail, setStatusDetail] = useState<string>("Checking whether Jara can join this call…")
  const [jarIdentity, setJaraIdentity] = useState<string | null>(null)
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null)
  const [publishEnabled, setPublishEnabled] = useState(true)
  const [mood, setMood] = useState<"listening" | "speaking" | "idle">("listening")
  const [speakingLevel, setSpeakingLevel] = useState(0)
  const [ask, setAsk] = useState("")
  const [asking, setAsking] = useState(false)
  const [askNote, setAskNote] = useState<string | null>(null)

  const tokenRef = useRef<{ url: string; token: string; identity: string } | null>(null)
  const publisherRef = useRef<JaraPublisherHandle | null>(null)
  const isPublisherRef = useRef(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const rafRef = useRef<number>(0)
  const publishInFlightRef = useRef(false)

  // 1. Ask the server whether Jara may join this call (membership + kill switch + SFU).
  useEffect(() => {
    let cancelled = false
    async function check() {
      try {
        const res = await fetch("/api/livekit/jara-participant", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId }),
        })
        const body = await res.json().catch(() => ({}))
        if (cancelled) return
        if (res.ok && body?.token && body?.url) {
          tokenRef.current = { url: body.url, token: body.token, identity: body.identity ?? "jara-ai-system-001" }
          setJaraIdentity(tokenRef.current.identity)
          setStageStatus("connecting")
          setStatusDetail("Joining the room as Jara · AI Assistant…")
          return
        }
        const err: string = body?.error || `HTTP ${res.status}`
        if (res.status === 503) {
          setStageStatus("unavailable")
          setStatusDetail("LiveKit SFU is not configured on this deployment — Jara appears locally only and cannot be published into the call.")
        } else if (res.status === 403) {
          setStageStatus("disabled")
          setStatusDetail("Jara calls are disabled by a Super Admin.")
        } else if (res.status === 409 && body?.alreadyInCall) {
          // Spectator role: Jara is published from another member's device —
          // we simply receive her tracks. We do not synthesize or play her
          // voice locally, or it would double with the room track.
          setStageStatus("already")
          setStatusDetail(body?.error || "Jara is already presenting in this call — you are receiving her tracks.")
        } else if (res.status === 409) {
          setStageStatus("not_participant")
          setStatusDetail("Jara is not a participant in this conversation. Add her to the conversation before bringing her into the call.")
        } else if (res.status === 401) {
          setStageStatus("error")
          setStatusDetail("Sign-in required.")
        } else {
          setStageStatus("error")
          setStatusDetail(`Jara cannot join the call: ${err}`)
        }
      } catch (err) {
        if (cancelled) return
        setStageStatus("error")
        setStatusDetail(`Jara availability check failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    void check()
    return () => {
      cancelled = true
    }
  }, [conversationId])

  // 2. When we have both a token and the avatar canvas, publish.
  useEffect(() => {
    if (stageStatus !== "connecting" || !canvas || !publishEnabled || publishInFlightRef.current) return
    const creds = tokenRef.current
    if (!creds) return
    publishInFlightRef.current = true
    let cancelled = false
    publishJaraToRoom({
      url: creds.url,
      token: creds.token,
      canvas,
      audioTrack: jaraOutgoingAudioTrack(),
      onState: (state: JaraPublisherState, detail?: string) => {
        if (cancelled) return
        if (state === "publishing") {
          isPublisherRef.current = true
          setStageStatus("publishing")
          setStatusDetail("Live in the room as “Jara · AI Assistant” — participants receive her avatar video and voice.")
        } else if (state === "error") {
          setStageStatus("error")
          setStatusDetail(`Publishing failed: ${detail || "unknown error"}`)
        } else if (state === "idle") {
          isPublisherRef.current = false
          setStageStatus("off")
          setStatusDetail("Jara left the room.")
        }
      },
    })
      .then((handle) => {
        publisherRef.current = handle
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setStageStatus("error")
        setStatusDetail(`Publishing failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      .finally(() => {
        publishInFlightRef.current = false
      })
    return () => {
      cancelled = true
    }
  }, [stageStatus, canvas, publishEnabled])

  // 3. Tear down the publisher on unmount or when the user toggles Jara out.
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current)
      if (audioRef.current) {
        try {
          audioRef.current.pause()
        } catch {
          /* no-op */
        }
        audioRef.current = null
      }
      const pub = publisherRef.current
      publisherRef.current = null
      if (pub) void pub.disconnect()
    }
  }, [])

  const speakReply = useCallback(async (text: string) => {
    if (!text.trim()) return
    // Spectator mode (another device publishes Jara): rely on the room's
    // jara-voice track — local synthesis would double and desync the audio.
    if (!isPublisherRef.current) return
    // Barge-in: one Jara utterance at a time.
    if (audioRef.current) {
      try {
        audioRef.current.pause()
      } catch {
        /* no-op */
      }
      audioRef.current = null
    }
    setMood("speaking")
    try {
      const res = await fetch("/api/jara/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body?.configured || !body?.audioBase64) {
        setAskNote("Server TTS is not configured — Jara's reply is visible in the chat but cannot be published as voice. Browser speech is never transmitted to the room.")
        setMood("listening")
        return
      }
      const audio = new Audio(`data:${body.mimeType || "audio/wav"};base64,${body.audioBase64}`)
      audioRef.current = audio
      getJaraAudioBus() // ensure the graph (and outgoing track) exists before attach
      const analyser = attachElementToJaraBus(audio)
      if (analyser) {
        const freq = new Uint8Array(analyser.frequencyBinCount)
        const tick = () => {
          if (!audioRef.current) return
          analyser.getByteFrequencyData(freq)
          const level = Math.min(1, freq.reduce((a, b) => a + b, 0) / (freq.length * 140))
          setSpeakingLevel(level)
          rafRef.current = requestAnimationFrame(tick)
        }
        audio.addEventListener("play", () => {
          rafRef.current = requestAnimationFrame(tick)
        })
      }
      audio.onended = () => {
        cancelAnimationFrame(rafRef.current)
        setSpeakingLevel(0)
        setMood("listening")
        if (audioRef.current === audio) audioRef.current = null
      }
      audio.onerror = () => {
        cancelAnimationFrame(rafRef.current)
        setSpeakingLevel(0)
        setMood("idle")
        if (audioRef.current === audio) audioRef.current = null
      }
      await audio.play()
      setAskNote(null)
    } catch (err) {
      setAskNote(`Voice playback failed: ${err instanceof Error ? err.message : String(err)}`)
      setMood("idle")
    }
  }, [])

  // 4. Speak Jara's replies when they arrive over the shared socket.
  useEffect(() => {
    if (!socket || !jarIdentity) return
    const onNew = (msg: any) => {
      if (!msg || msg.senderId !== jarIdentity) return
      const inThread = (msg.conversationId && msg.conversationId === conversationId) || (msg.groupId && msg.groupId === conversationId)
      if (!inThread || typeof msg.content !== "string") return
      void speakReply(msg.content)
    }
    socket.on("message:new", onNew)
    return () => {
      socket.off("message:new", onNew)
    }
  }, [socket, jarIdentity, conversationId, speakReply])

  // 5. “Ask Jara” → an ordinary conversation message; the governed responder
  //    answers (and fans the reply over `message:new`) as it does anywhere else.
  const askJara = useCallback(async () => {
    const text = ask.trim()
    if (!text || asking) return
    setAsking(true)
    setAskNote(null)
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: `Jara, ${text}` }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
      setAsk("")
    } catch (err) {
      setAskNote(`Could not send: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setAsking(false)
    }
  }, [ask, asking, conversationId])

  const publishing = stageStatus === "publishing"

  return (
    <div
      data-testid="jara-call-stage"
      className="w-full max-w-2xl mx-auto rounded-2xl border border-emerald-500/30 bg-zinc-950/80 backdrop-blur p-3 flex items-center gap-3"
    >
      <div className="relative shrink-0">
        <JaraHumanAvatar
          mood={mood}
          speakingLevel={speakingLevel}
          size="sm"
          onCanvas={setCanvas}
          onRendererStatus={(s) => {
            if (s === "fallback" && publishing) {
              setAskNote("3D renderer unavailable on this device — Jara's published video frame is the labeled fallback.")
            }
          }}
        />
        <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-600 text-[9px] font-semibold text-white whitespace-nowrap">
          <Sparkles className="w-2.5 h-2.5" /> Jara · AI
        </span>
      </div>

      <div className="flex-1 min-w-0 flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-emerald-300">Jara · AI Assistant</div>
          {(stageStatus === "checking" || stageStatus === "connecting") && (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" aria-label="Checking Jara" />
          )}
          {stageStatus === "already" ? (
            <span
              className="text-[10px] px-2 py-0.5 rounded-full border border-violet-500/40 text-violet-300"
              title="Jara is published from another member's device; this device receives her tracks"
            >
              Spectating · Jara presents from another device
            </span>
          ) : (
          <button
            type="button"
            className={`text-[10px] px-2 py-0.5 rounded-full border ${
              publishEnabled ? "border-emerald-500/40 text-emerald-300" : "border-zinc-600 text-zinc-400"
            }`}
            onClick={() => {
              setPublishEnabled((v) => {
                const next = !v
                if (!next && publisherRef.current) {
                  isPublisherRef.current = false
                  void publisherRef.current.disconnect()
                  publisherRef.current = null
                  setStageStatus("off")
                  setStatusDetail("Jara publishing is off — participants no longer receive her tracks.")
                } else if (next && tokenRef.current) {
                  setStageStatus("connecting")
                  setStatusDetail("Rejoining the room as Jara · AI Assistant…")
                }
                return next
              })
            }}
          >
            {publishEnabled ? "In room · tap to mute" : "Out of room · tap to join"}
          </button>
          )}
        </div>
        <p className="text-[10px] leading-snug text-zinc-400">{statusDetail}</p>

        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            void askJara()
          }}
        >
          <Mic2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden />
          <Input
            value={ask}
            onChange={(e) => setAsk(e.target.value)}
            placeholder="Ask Jara… (sent as a message in this conversation)"
            className="h-7 text-[11px] bg-white/5 border-white/10"
            aria-label="Ask Jara"
          />
          <Button type="submit" size="sm" variant="secondary" className="h-7 px-2" disabled={asking || !ask.trim()} aria-label="Send to Jara">
            {asking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
          </Button>
        </form>
        {askNote && (
          <p className="text-[10px] text-amber-300/90 flex items-start gap-1">
            <AlertCircle className="w-3 h-3 mt-0.5 shrink-0" /> {askNote}
          </p>
        )}
      </div>
    </div>
  )
}
