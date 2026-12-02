"use client"

/**
 * JaraCallStage — Jara as a real, publishing participant inside a group call.
 *
 * What this does (and does not):
 * - Jara's live WebGL avatar frames are captured from the very canvas being
 *   rendered on screen (`captureStream`) and published into the LiveKit room as
 *   the `jara-video` track. Every authorized participant receives it.
 * - Jara's spoken replies are synthesized by the governed server TTS path and
 *   routed through the shared audio bus to the `jara-voice` room track. The
 *   presenter hears that subscribed room track, not a duplicate local copy.
 * - Other participants see "Jara · AI Assistant" (AI badge) via the LiveKit
 *   participant metadata set at token mint time.
 * - If the SFU is unconfigured, calls are disabled, Jara is not a participant
 *   of this conversation, or server TTS is missing, the stage says so
 *   explicitly. It never fakes a connected state.
 * - Browser speechSynthesis is never published (it cannot be captured); when
 *   server TTS is unavailable, replies are shown as text only.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Sparkles, Mic2, Loader2, AlertCircle, Send, Ear, EarOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { JaraHumanAvatar, type JaraRendererStatus } from "@/components/jara/JaraHumanAvatar"
import { publishJaraToRoom, type JaraPublisherHandle, type JaraPublisherState } from "@/lib/jara-media-publisher"
import { attachElementToJaraBus, getJaraAudioBus, jaraOutgoingAudioTrack } from "@/lib/jara-audio-bus"
import {
  createTurnController,
  noteAcceptedTranscript,
  pushFrame,
  setJaraSpeaking,
  shouldRejectTranscript,
  splitSentencesForSpeech,
} from "@/lib/jara-voice-turn"
import { byteTimeDomainToRms } from "@/lib/jara-vad"
import { inferEmotion, type EmotionInference } from "@/lib/jara-expression"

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
  const [avatarStatus, setAvatarStatus] = useState<JaraRendererStatus>("loading")
  const [publishEnabled, setPublishEnabled] = useState(true)
  const [connectAttempt, setConnectAttempt] = useState(0)
  const [mood, setMood] = useState<"listening" | "speaking" | "idle" | "interrupted">("listening")
  const [speakingLevel, setSpeakingLevel] = useState(0)
  const [ask, setAsk] = useState("")
  const [asking, setAsking] = useState(false)
  const [askNote, setAskNote] = useState<string | null>(null)
  // Joining Jara to a room is not permission to transcribe its participants.
  const [earsOn, setEarsOn] = useState(false)
  const [lastHeard, setLastHeard] = useState<string | null>(null)
  const [replyEmotion, setReplyEmotion] = useState<EmotionInference | null>(null)

  const earsOnRef = useRef(false)
  const tokenRef = useRef<{ url: string; token: string; identity: string } | null>(null)
  const publisherRef = useRef<JaraPublisherHandle | null>(null)
  const isPublisherRef = useRef(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const rafRef = useRef<number>(0)
  const publishInFlightRef = useRef(false)
  const publisherGenerationRef = useRef(0)
  const publishEnabledRef = useRef(true)
  const mountedRef = useRef(true)
  // Remote-audio capture (hands-free listening): mix tracks from the room into
  // a silent capture graph for VAD + MediaRecorder. Nothing is played locally.
  const remoteTracksRef = useRef<Map<string, MediaStreamTrack>>(new Map())
  const mixCtxRef = useRef<AudioContext | null>(null)
  const mixMergerRef = useRef<GainNode | null>(null)
  const mixAnalyserRef = useRef<AnalyserNode | null>(null)
  const mixDestRef = useRef<MediaStreamAudioDestinationNode | null>(null)
  const mixSourcesRef = useRef(new Map<MediaStreamTrack, MediaStreamAudioSourceNode>())
  const listenRafRef = useRef<number>(0)
  const lastFrameAtRef = useRef<number>(0)
  const turnRef = useRef(createTurnController())
  const recorderRef = useRef<MediaRecorder | null>(null)
  const pendingVoiceTurnsRef = useRef(new Set<AbortController>())
  const speechGenerationRef = useRef(0)
  const recordingActiveRef = useRef(false)
  const bargePauseRef = useRef(false)

  useEffect(() => {
    earsOnRef.current = earsOn
  }, [earsOn])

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

  // 2b. Hands-free listening: build a silent mixdown of the room's remote audio,
  // run VAD/end-of-turn detection on it, record each utterance, transcribe via
  // /api/jara/voice-turn, and inject the transcript into the ordinary messages
  // pipeline (same governance as typing "Jara, …"). Barge-in during JARA speech
  // stops her playback immediately.
  const attachRemoteTrackToMix = useCallback((track: MediaStreamTrack) => {
    const merger = mixMergerRef.current
    const ctx = mixCtxRef.current
    if (!merger || !ctx || mixSourcesRef.current.has(track)) return // tracks may arrive before the mix
    try {
      const source = ctx.createMediaStreamSource(new MediaStream([track]))
      source.connect(merger)
      mixSourcesRef.current.set(track, source)
    } catch {
      /* track not usable for capture */
    }
  }, [])

  const stopRecorder = useCallback(() => {
    for (const controller of pendingVoiceTurnsRef.current) controller.abort()
    pendingVoiceTurnsRef.current.clear()
    const rec = recorderRef.current
    recorderRef.current = null
    recordingActiveRef.current = false
    if (rec && rec.state !== "inactive") {
      try { rec.stop() } catch { /* no-op */ }
    }
  }, [])

  const startRecorder = useCallback(() => {
    const dest = mixDestRef.current
    if (!dest || recordingActiveRef.current) return
    if (typeof MediaRecorder === "undefined") return
    try {
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : undefined
      const chunks: Blob[] = []
      const rec = mime ? new MediaRecorder(dest.stream, { mimeType: mime }) : new MediaRecorder(dest.stream)
      rec.ondataavailable = (e: BlobEvent) => {
        if (e.data && e.data.size > 0) chunks.push(e.data)
      }
      // Each recorder owns its own chunks: a later utterance may begin while
      // this one is still awaiting its final dataavailable event.
      ;(rec as MediaRecorder & { jaraChunks?: Blob[] }).jaraChunks = chunks
      rec.start(250)
      recorderRef.current = rec
      recordingActiveRef.current = true
    } catch {
      recordingActiveRef.current = false
    }
  }, [])

  const stopAndTranscribe = useCallback(async () => {
    const rec = recorderRef.current
    recorderRef.current = null
    recordingActiveRef.current = false
    if (!rec || rec.state === "inactive") return
    const mime = rec.mimeType || "audio/webm"
    const controller = new AbortController()
    pendingVoiceTurnsRef.current.add(controller)
    try {
      const blob: Blob = await new Promise((resolve) => {
        rec.onstop = () => resolve(new Blob((rec as MediaRecorder & { jaraChunks?: Blob[] }).jaraChunks || [], { type: mime }))
        try { rec.stop() } catch { resolve(new Blob([], { type: mime })) }
      })
      if (controller.signal.aborted || blob.size < 1024) return // cancelled or too small

      const form = new FormData()
      const ext = mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm"
      form.append("audio", blob, `turn.${ext}`)
      form.append("conversationId", conversationId)
      const res = await fetch("/api/jara/voice-turn", { method: "POST", body: form, signal: controller.signal })
      const body = await res.json().catch(() => ({}))
      if (controller.signal.aborted) return
      const now = Date.now()
      if (!res.ok || !body?.text) {
        if (res.status === 503) {
          setAskNote("Voice listening needs a server ASR endpoint (set JARA_ASR_URL / FASTER_WHISPER_URL). Falling back to typed requests only.")
        }
        return
      }
      const verdict = shouldRejectTranscript(turnRef.current, String(body.text), now)
      if (verdict.reject) return
      noteAcceptedTranscript(turnRef.current, String(body.text), now)
      const heard = String(body.text).trim()
      setLastHeard(heard.slice(0, 140))
      // Same pipeline as typing — governed responder, mention detection, dedup lock, socket fan-out.
      const msgRes = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: `Jara, ${heard}` }),
        signal: controller.signal,
      })
      if (!msgRes.ok) {
        const errBody = await msgRes.json().catch(() => ({}))
        setAskNote(`Heard you, but could not deliver the message: ${errBody?.error || `HTTP ${msgRes.status}`}`)
      }
    } catch (err) {
      if (!controller.signal.aborted) setAskNote(`Voice turn failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      pendingVoiceTurnsRef.current.delete(controller)
    }
  }, [conversationId])

  const stopPlaybackForBargeIn = useCallback(() => {
    speechGenerationRef.current += 1
    bargePauseRef.current = true
    const audio = audioRef.current
    if (audio) {
      try { audio.pause() } catch { /* no-op */ }
    }
    cancelAnimationFrame(rafRef.current)
    setSpeakingLevel(0)
    setMood("interrupted")
    setJaraSpeaking(turnRef.current, false)
    window.setTimeout(() => setMood((m) => (m === "interrupted" ? "listening" : m)), 1400)
  }, [])

  // Build/tear down the listening graph. Depends on publish state so the room
  // (and its remote tracks) exists before we wire the mix.
  useEffect(() => {
    if (!earsOn) return
    if (stageStatus !== "publishing") return // only the presenting device owns Jara's room connection
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!AC) return
    // Discard any partial VAD state from a prior muted/listening session.
    turnRef.current = createTurnController()
    setJaraSpeaking(turnRef.current, Boolean(audioRef.current && !audioRef.current.paused))
    const ctx = new AC()
    const merger = ctx.createGain()
    merger.gain.value = 1
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    const dest = ctx.createMediaStreamDestination()
    merger.connect(analyser)
    merger.connect(dest) // silent sink — never ctx.destination
    mixCtxRef.current = ctx
    mixMergerRef.current = merger
    mixAnalyserRef.current = analyser
    mixDestRef.current = dest
    const sources = mixSourcesRef.current
    sources.clear()
    for (const track of remoteTracksRef.current.values()) attachRemoteTrackToMix(track)

    const bytes = new Uint8Array(analyser.fftSize)
    lastFrameAtRef.current = performance.now()
    const tick = () => {
      const analyserNode = mixAnalyserRef.current
      if (!analyserNode) return
      listenRafRef.current = requestAnimationFrame(tick)
      const now = performance.now()
      const dt = now - lastFrameAtRef.current
      if (dt < 23) return
      lastFrameAtRef.current = now
      analyserNode.getByteTimeDomainData(bytes)
      const rms = byteTimeDomainToRms(bytes)
      const events = pushFrame(turnRef.current, rms, dt)
      for (const ev of events) {
        if (ev.type === "utterance_start") startRecorder()
        else if (ev.type === "utterance_end") void stopAndTranscribe()
        else if (ev.type === "barge_in") stopPlaybackForBargeIn()
      }
    }
    listenRafRef.current = requestAnimationFrame(tick)

    return () => {
      cancelAnimationFrame(listenRafRef.current)
      stopRecorder()
      for (const src of sources.values()) { try { src.disconnect() } catch { /* no-op */ } }
      sources.clear()
      mixMergerRef.current = null
      mixAnalyserRef.current = null
      mixDestRef.current = null
      const c = mixCtxRef.current
      mixCtxRef.current = null
      if (c) c.close().catch(() => {})
    }
  }, [earsOn, stageStatus, attachRemoteTrackToMix, startRecorder, stopAndTranscribe, stopPlaybackForBargeIn, stopRecorder])

  // Mid-session ears toggle: (un)subscribe the room's remote audio on the live
  // publisher without re-creating anything. When the publisher does not exist
  // yet, the connect-time `listen` option governs instead.
  useEffect(() => {
    void publisherRef.current?.setListen?.(earsOn)
  }, [earsOn])

  // Mid-session kill switch: poll capability; disconnect JARA immediately if calls are disabled.
  useEffect(() => {
    if (stageStatus !== "publishing") return
    const t = setInterval(() => {
      fetch("/api/jara/calls-status", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((s) => {
          if (s && s.calls === false) {
            cancelAnimationFrame(listenRafRef.current)
            stopRecorder()
            speechGenerationRef.current += 1
            bargePauseRef.current = true
            if (audioRef.current) { try { audioRef.current.pause() } catch { /* no-op */ } }
            publisherGenerationRef.current += 1
            const pub = publisherRef.current
            publisherRef.current = null
            isPublisherRef.current = false
            if (pub) void pub.disconnect()
            setStageStatus("disabled")
            setStatusDetail("Jara calls were disabled by a Super Admin — the live session was stopped.")
          }
        })
        .catch(() => {})
    }, 10_000)
    return () => clearInterval(t)
  }, [stageStatus, stopRecorder])


  // 2. When we have both a token and the avatar canvas, publish.
  useEffect(() => {
    if (stageStatus !== "connecting" || (!canvas && avatarStatus !== "fallback") || !publishEnabled || publishInFlightRef.current) return
    const creds = tokenRef.current
    if (!creds) return
    publishInFlightRef.current = true
    const generation = ++publisherGenerationRef.current
    publishJaraToRoom({
      url: creds.url,
      token: creds.token,
      canvas,
      audioTrack: jaraOutgoingAudioTrack(),
      listen: earsOnRef.current,
      onRemoteAudioTrack: (track) => {
        if (generation !== publisherGenerationRef.current) return
        remoteTracksRef.current.set(track.id, track)
        attachRemoteTrackToMix(track)
      },
      onRemoteAudioTrackRemoved: (track) => {
        if (generation !== publisherGenerationRef.current) return
        remoteTracksRef.current.delete(track.id)
        const source = mixSourcesRef.current.get(track)
        if (source) { try { source.disconnect() } catch { /* no-op */ } }
        mixSourcesRef.current.delete(track)
      },
      onState: (state: JaraPublisherState, detail?: string) => {
        if (generation !== publisherGenerationRef.current || !mountedRef.current) return
        if (state === "publishing") {
          isPublisherRef.current = true
          setStageStatus("publishing")
          setStatusDetail(canvas
            ? "Live in the room as “Jara · AI Assistant” — participants receive her avatar video and voice."
            : "Live in the room as “Jara · AI Assistant” with audio only — the 3D renderer is unavailable on this device.")
        } else if (state === "error") {
          setStageStatus("error")
          setStatusDetail(`Publishing failed: ${detail || "unknown error"}`)
        } else if (state === "idle") {
          isPublisherRef.current = false
          speechGenerationRef.current += 1
          bargePauseRef.current = true
          if (audioRef.current) { try { audioRef.current.pause() } catch { /* no-op */ } }
          remoteTracksRef.current.clear()
          setStageStatus("off")
          setStatusDetail("Jara left the room.")
        }
      },
    })
      .then((handle) => {
        if (generation !== publisherGenerationRef.current || !mountedRef.current || !publishEnabledRef.current) {
          void handle.disconnect()
          return
        }
        publisherRef.current = handle
        // Ears may have been toggled during the asynchronous connection.
        void handle.setListen(earsOnRef.current)
      })
      .catch((err: unknown) => {
        if (generation !== publisherGenerationRef.current || !mountedRef.current) return
        setStageStatus("error")
        setStatusDetail(`Publishing failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      .finally(() => {
        publishInFlightRef.current = false
        // A rapid off/on while connecting must retry after the stale join exits.
        if (generation !== publisherGenerationRef.current && mountedRef.current && publishEnabledRef.current) {
          setConnectAttempt((n) => n + 1)
        }
      })
  }, [stageStatus, canvas, avatarStatus, publishEnabled, connectAttempt, attachRemoteTrackToMix])


  // 3. Tear down the publisher on unmount or when the user toggles Jara out.
  useEffect(() => {
    mountedRef.current = true
    const sources = mixSourcesRef.current
    return () => {
      mountedRef.current = false
      publisherGenerationRef.current += 1
      speechGenerationRef.current += 1
      bargePauseRef.current = true
      isPublisherRef.current = false
      cancelAnimationFrame(rafRef.current)
      cancelAnimationFrame(listenRafRef.current)
      stopRecorder()
      for (const src of sources.values()) { try { src.disconnect() } catch { /* no-op */ } }
      sources.clear()
      const c = mixCtxRef.current
      mixCtxRef.current = null
      if (c) c.close().catch(() => {})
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Play ONE synthesized chunk; resolves on end OR when a barge-in pauses it.
  const playChunk = useCallback(async (audioBase64: string, mimeType: string): Promise<void> => {
    const audio = new Audio(`data:${mimeType || "audio/wav"};base64,${audioBase64}`)
    audioRef.current = audio
    getJaraAudioBus() // ensure the graph (and outgoing track) exists before attach
    // The presenter's human room connection receives Jara's published audio;
    // avoid playing a second local copy via the Web Audio speaker destination.
    const analyser = attachElementToJaraBus(audio, { localPlayback: false })
    if (analyser) {
      const freq = new Uint8Array(analyser.frequencyBinCount)
      const tick = () => {
        if (!audioRef.current || audioRef.current !== audio) return
        analyser.getByteFrequencyData(freq)
        const level = Math.min(1, freq.reduce((a, b) => a + b, 0) / (freq.length * 140))
        setSpeakingLevel(level)
        rafRef.current = requestAnimationFrame(tick)
      }
      audio.addEventListener("play", () => {
        rafRef.current = requestAnimationFrame(tick)
      })
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        audio.onended = null
        audio.onerror = null
        audio.onpause = null
        try { analyser?.disconnect() } catch { /* already disconnected */ }
        if (audioRef.current === audio) {
          cancelAnimationFrame(rafRef.current)
          setSpeakingLevel(0)
          audioRef.current = null
        }
        resolve()
      }
      audio.onended = done
      audio.onerror = done
      audio.onpause = done
      audio.play().catch(done)
    })
  }, [])

  const speakReply = useCallback(async (text: string) => {
    if (!text.trim()) return
    // Spectator mode (another device publishes Jara): rely on the room's
    // jara-voice track — local synthesis would double and desync the audio.
    if (!isPublisherRef.current) return
    const generation = ++speechGenerationRef.current
    // Barge-in: one Jara utterance at a time.
    if (audioRef.current) {
      bargePauseRef.current = true
      try { audioRef.current.pause() } catch { /* no-op */ }
      audioRef.current = null
    }
    bargePauseRef.current = false
    setMood("speaking")
    setJaraSpeaking(turnRef.current, true)
    setReplyEmotion(inferEmotion(text))
    try {
      // Long replies are synthesized sentence-by-sentence so the room hears
      // the first audio sooner and barge-in can interrupt between chunks.
      const chunks = splitSentencesForSpeech(text, 220)
      for (const chunk of chunks) {
        if (!isPublisherRef.current || generation !== speechGenerationRef.current) break
        let body: any = null
        try {
          const res = await fetch("/api/jara/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: chunk }),
          })
          body = await res.json().catch(() => ({}))
          if (!isPublisherRef.current || generation !== speechGenerationRef.current) break
          if (!res.ok || !body?.configured || !body?.audioBase64) {
            if (!body?.configured) {
              setAskNote("Server TTS is not configured — Jara's reply is visible in the chat but cannot be published as voice. Browser speech is never transmitted to the room.")
            } else {
              setAskNote(`Voice synthesis failed for a segment: ${body?.error || `HTTP ${res.status}`}`)
            }
            break
          }
        } catch (err) {
          if (isPublisherRef.current && generation === speechGenerationRef.current) {
            setAskNote(`Voice playback failed: ${err instanceof Error ? err.message : String(err)}`)
          }
          break
        }
        // A barge-in, a newer reply, or disconnect can occur during synthesis.
        if (!isPublisherRef.current || generation !== speechGenerationRef.current) break
        await playChunk(String(body.audioBase64), String(body.mimeType || "audio/wav"))
        if (bargePauseRef.current) break // interrupted by the human — stop synthesizing further chunks
      }
    } finally {
      if (generation === speechGenerationRef.current) {
        bargePauseRef.current = false
        setSpeakingLevel(0)
        setMood("listening")
        setJaraSpeaking(turnRef.current, false)
      }
    }
  }, [playChunk])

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
          emotion={replyEmotion}
          onCanvas={setCanvas}
          onRendererStatus={(s) => {
            setAvatarStatus(s)
            if (s === "fallback") {
              setAskNote("3D renderer unavailable on this device — Jara can join with audio only, not avatar video.")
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
              const next = !publishEnabledRef.current
              publishEnabledRef.current = next
              setPublishEnabled(next)
              if (!next) {
                publisherGenerationRef.current += 1
                stopRecorder()
                speechGenerationRef.current += 1
                bargePauseRef.current = true
                if (audioRef.current) { try { audioRef.current.pause() } catch { /* no-op */ } }
                isPublisherRef.current = false
                remoteTracksRef.current.clear()
                const pub = publisherRef.current
                publisherRef.current = null
                if (pub) void pub.disconnect()
                setStageStatus("off")
                setStatusDetail("Jara publishing is off — participants no longer receive her tracks.")
              } else if (tokenRef.current) {
                setStageStatus("connecting")
                setStatusDetail("Rejoining the room as Jara · AI Assistant…")
              }
            }}
          >
            {publishing ? "In room · tap to leave" : publishEnabled ? "Joining enabled · tap to cancel" : "Out of room · tap to join"}
          </button>
          )}
          {stageStatus === "already" ? (
            <span className="text-[10px] text-zinc-400">Listening controlled by presenting device</span>
          ) : <button
            type="button"
            className={`text-[10px] px-2 py-0.5 rounded-full border inline-flex items-center gap-1 ${
              earsOn ? "border-sky-500/40 text-sky-300" : "border-zinc-600 text-zinc-400"
            }`}
            title={earsOn ? "Jara can hear the room (AI) — tap to mute her ears" : "Jara is not listening — enable only after all participants agree to transcription"}
            onClick={() => {
              if (earsOnRef.current) {
                earsOnRef.current = false
                stopRecorder()
              } else {
                earsOnRef.current = true
              }
              setEarsOn(earsOnRef.current)
            }}
            aria-pressed={earsOn}
          >
            {earsOn ? <Ear className="w-3 h-3" /> : <EarOff className="w-3 h-3" />}
            {earsOn ? (publishing ? "Listening" : "Ears enabled") : "Ears off"}
          </button>}
        </div>
        <p className="text-[10px] leading-snug text-zinc-400">{statusDetail}</p>
        {stageStatus !== "already" && (
          <p className="text-[10px] leading-snug text-zinc-400">Listening is off by default. Enable it only with every participant's consent; speech may be sent to the configured transcription service.</p>
        )}
        {lastHeard && (
          <p className="text-[10px] text-sky-300/80 flex items-center gap-1 truncate" title={lastHeard}>
            <Ear className="w-3 h-3 shrink-0" /> Heard: “{lastHeard}”
          </p>
        )}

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
