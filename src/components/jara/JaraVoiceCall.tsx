"use client"

import { useEffect, useRef, useState, useCallback } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Mic, MicOff, PhoneOff, Volume2, Loader2, AlertCircle, Waves,
  Video, VideoOff, Camera, Sparkles, Maximize2, Send, RefreshCw,
  Square, Hand, Radio,
} from "lucide-react"
import { JaraAvatar } from "./JaraAvatar"
import { JaraOfficeAvatar } from "./JaraOfficeAvatar"
import { JaraHumanAvatar } from "./JaraHumanAvatar"
import { useJaraMynah } from "@/hooks/useJaraMynah"
import { toast } from "sonner"

type CallState = "idle" | "requesting" | "active" | "reconnecting" | "ended" | "error"
type JaraMood = "idle" | "listening" | "speaking" | "thinking" | "interrupted"

interface CallProviderSnapshot {
  stt: { provider: "whisper" | "browser-fallback"; configured: boolean; local: boolean }
  tts: { provider: "piper" | "browser-fallback"; configured: boolean; local: boolean }
  livekit: { configured: boolean }
}

interface CallVisionSnapshot {
  configured: boolean
  permitted: boolean
  localFirst: boolean
  provider: string | null
  model: string | null
  blockedReason: string | null
}

interface CallSessionInfo {
  sessionId: string
  callType: "audio" | "video"
  state: string
  aiIdentity?: { displayName?: string; isAI?: boolean; label?: string }
  providers?: CallProviderSnapshot
  vision?: CallVisionSnapshot
  livekit?: { configured: boolean; roomName: string | null }
  metrics?: { avgSttMs: number; avgLlmMs: number; avgFirstAudioMs: number; avgTotalMs: number }
}

interface JaraVoiceCallProps {
  config: any
  initialMode?: "audio" | "video"
  onEnd: () => void
  onTranscript?: (text: string, isUser: boolean) => void
}

export function JaraVoiceCall({ config, initialMode = "audio", onEnd, onTranscript }: JaraVoiceCallProps) {
  const [callMode, setCallMode] = useState<"audio" | "video">(initialMode)
  const [state, setState] = useState<CallState>("idle")
  const [voiceReady, setVoiceReady] = useState(false)
  const [muted, setMuted] = useState(false)
  const [cameraOn, setCameraOn] = useState(initialMode === "video")
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user")
  const [presentationGuide, setPresentationGuide] = useState(initialMode === "video")
  // Sensitive capture, retention and vision analysis require affirmative
  // consent for this session; choosing a video mode is not itself consent.
  const [transcriptionConsent, setTranscriptionConsent] = useState(false)
  const [retainTranscript, setRetainTranscript] = useState(false)
  const [visionConsent, setVisionConsent] = useState(false)
  const [lowResourceAvatar, setLowResourceAvatar] = useState(false)
  const [framing, setFraming] = useState<"full-body" | "upper-body">("full-body")
  const [jaraMood, setJaraMood] = useState<JaraMood>("idle")
  const [speakingLevel, setSpeakingLevel] = useState(0)
  const [humanRendererStatus, setHumanRendererStatus] = useState<"loading" | "3d" | "fallback">("loading")
  const [transcript, setTranscript] = useState("")
  const [streamingReply, setStreamingReply] = useState("")
  const [interim, setInterim] = useState("")
  const [typedInput, setTypedInput] = useState("")
  const [srAvailable, setSrAvailable] = useState(true)
  const [recordingTurn, setRecordingTurn] = useState(false)
  const [sessionInfo, setSessionInfo] = useState<CallSessionInfo | null>(null)
  const [lastTurnMetrics, setLastTurnMetrics] = useState<{
    sttMs: number
    llmMs: number
    totalMs: number
    sttProvider: string
    ttsProvider: string
    usedVision: boolean
  } | null>(null)
  const [connectionWarning, setConnectionWarning] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Optional photoreal provider. With no Mynah deployment this stays null and
  // every avatar branch below behaves exactly as before.
  const mynah = useJaraMynah()

  const sessionIdRef = useRef<string | null>(null)
  const lifecycleRef = useRef(0)
  const mediaRequestRef = useRef(0)
  const analysisCtxRef = useRef<AudioContext | null>(null)
  const turnAbortRef = useRef<AbortController | null>(null)
  const recognitionRef = useRef<any>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recordedChunksRef = useRef<Blob[]>([])
  const synthRef = useRef<SpeechSynthesisUtterance | null>(null)
  const playbackGenerationRef = useRef(0)
  const playbackCleanupRef = useRef<(() => void) | null>(null)
  const listeningRef = useRef(true)
  const historyRef = useRef<{ role: string; content: string; audioBase64?: string; audioMimeType?: string }[]>([])
  const speakingRef = useRef(false)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const mutedRef = useRef(false)

  useEffect(() => {
    mutedRef.current = muted
  }, [muted])

  const captureCameraFrame = useCallback((): string | null => {
    if (!cameraOn || !visionConsent || !videoRef.current) return null
    const video = videoRef.current
    if (!video.videoWidth || !video.videoHeight) return null
    try {
      const canvas = canvasRef.current || document.createElement("canvas")
      canvasRef.current = canvas
      const maxDim = 640
      const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight))
      canvas.width = Math.max(160, Math.round(video.videoWidth * scale))
      canvas.height = Math.max(120, Math.round(video.videoHeight * scale))
      const ctx = canvas.getContext("2d")
      if (!ctx) return null
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL("image/jpeg", 0.72)
    } catch {
      return null
    }
  }, [cameraOn, visionConsent])

  const stopAudioPlayback = useCallback(() => {
    // Invalidate pending play() promises and detach old handlers before pause;
    // paused media does not reliably fire ended/error to release its graph.
    playbackGenerationRef.current += 1
    const utterance = synthRef.current
    const cleanup = playbackCleanupRef.current
    playbackCleanupRef.current = null
    cleanup?.()
    synthRef.current = null
    if (utterance && typeof window !== "undefined" && window.speechSynthesis) {
      utterance.onboundary = null
      utterance.onend = null
      utterance.onerror = null
      try { window.speechSynthesis.cancel() } catch {}
    }
    audioRef.current = null
    setSpeakingLevel(0)
    speakingRef.current = false
  }, [])

  const releaseCallResources = useCallback(() => {
    // Invalidate first: late permission/session responses must dispose their
    // own resources instead of resurrecting a call after it was closed.
    lifecycleRef.current += 1
    mediaRequestRef.current += 1
    listeningRef.current = false
    turnAbortRef.current?.abort()
    const recorder = mediaRecorderRef.current
    mediaRecorderRef.current = null
    if (recorder) {
      recorder.onstop = null // ending a call must not submit a partial recording
      try { if (recorder.state !== "inactive") recorder.stop() } catch { /* already stopped */ }
    }
    recordedChunksRef.current = []
    const recognition = recognitionRef.current
    recognitionRef.current = null
    if (recognition) {
      recognition.onend = null
      recognition.onresult = null
      try { recognition.stop() } catch { /* already stopped */ }
    }
    stopAudioPlayback()
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    analyserRef.current = null
    const ctx = analysisCtxRef.current
    analysisCtxRef.current = null
    if (ctx) void ctx.close().catch(() => {})
    const sid = sessionIdRef.current
    sessionIdRef.current = null
    if (sid) {
      void fetch(`/api/jara/call/${encodeURIComponent(sid)}`, { method: "DELETE" }).catch(() => {})
    }
  }, [stopAudioPlayback])

  const speak = useCallback(async (text: string, audioBase64?: string | null, audioMimeType?: string) => {
    if (!text && !audioBase64) return
    stopAudioPlayback()
    const generation = playbackGenerationRef.current
    const current = () => playbackGenerationRef.current === generation
    setJaraMood("speaking")
    speakingRef.current = true

    if (audioBase64) {
      const audio = new Audio(`data:${audioMimeType || "audio/wav"};base64,${audioBase64}`)
      audioRef.current = audio
      let rafId = 0
      let audioCtx: AudioContext | null = null
      const dispose = () => {
        if (rafId) cancelAnimationFrame(rafId)
        audio.onended = null
        audio.onerror = null
        try { audio.pause() } catch {}
        if (audioCtx) { void audioCtx.close().catch(() => {}); audioCtx = null }
        if (audioRef.current === audio) audioRef.current = null
        if (playbackCleanupRef.current === dispose) playbackCleanupRef.current = null
      }
      playbackCleanupRef.current = dispose
      try {
        try {
          const Ctx = window.AudioContext || (window as any).webkitAudioContext
          audioCtx = new Ctx()
          const source = audioCtx!.createMediaElementSource(audio)
          const analyser = audioCtx!.createAnalyser()
          analyser.fftSize = 128
          source.connect(analyser)
          analyser.connect(audioCtx!.destination)
          const freq = new Uint8Array(analyser.frequencyBinCount)
          const tick = () => {
            if (!current() || !speakingRef.current) return
            analyser.getByteFrequencyData(freq)
            setSpeakingLevel(Math.min(1, freq.reduce((a, b) => a + b, 0) / (freq.length * 140)))
            rafId = requestAnimationFrame(tick)
          }
          rafId = requestAnimationFrame(tick)
        } catch { /* Playback may still work without the optional analyser. */ }
        audio.onended = () => {
          dispose()
          if (!current()) return
          setSpeakingLevel(0)
          setJaraMood("listening")
          speakingRef.current = false
          if (!mutedRef.current) { try { recognitionRef.current?.start() } catch {} }
        }
        audio.onerror = () => {
          dispose()
          if (!current()) return
          setSpeakingLevel(0)
          setJaraMood("idle")
          speakingRef.current = false
        }
        await audio.play()
        if (!current()) dispose()
        return
      } catch {
        dispose()
        if (!current()) return
        // Browser autoplay/decode failed; try the labelled browser TTS fallback.
      }
    }

    if (typeof window === "undefined" || !window.speechSynthesis || !text) {
      setSpeakingLevel(0)
      setJaraMood("listening")
      speakingRef.current = false
      return
    }

    speakingRef.current = true
    setJaraMood("speaking")
    const voices = window.speechSynthesis.getVoices()
    let voice: SpeechSynthesisVoice | null = null
    const lang = config?.voiceLanguage || "bn"
    if (lang === "bn") {
      voice = voices.find((v) => v.lang.toLowerCase().includes("bn") || v.name.toLowerCase().includes("bengali") || v.name.toLowerCase().includes("bangla")) || null
    }
    if (!voice) voice = voices.find((v) => v.lang.startsWith("en")) || voices[0] || null
    const utter = new SpeechSynthesisUtterance(text)
    if (voice) utter.voice = voice
    utter.rate = Number(config?.speakingSpeed) || 1.0
    utter.pitch = Number(config?.pitch) || 1.0
    utter.lang = lang === "bn" ? "bn-BD" : "en-US"
    // SpeechSynthesis exposes word boundaries, not a capturable audio waveform.
    // Do not present random animation as measured lip-sync.
    let boundaryTimer: ReturnType<typeof setTimeout> | null = null
    const dispose = () => {
      if (boundaryTimer) clearTimeout(boundaryTimer)
      utter.onboundary = null
      utter.onend = null
      utter.onerror = null
      if (synthRef.current === utter) synthRef.current = null
      if (playbackCleanupRef.current === dispose) playbackCleanupRef.current = null
    }
    utter.onboundary = () => {
      if (!current()) return
      setSpeakingLevel(0.5)
      if (boundaryTimer) clearTimeout(boundaryTimer)
      boundaryTimer = setTimeout(() => { if (current()) setSpeakingLevel(0) }, 100)
    }
    utter.onend = () => {
      dispose()
      if (!current()) return
      setSpeakingLevel(0)
      setJaraMood("listening")
      speakingRef.current = false
      if (!mutedRef.current) { try { recognitionRef.current?.start() } catch {} }
    }
    utter.onerror = () => {
      dispose()
      if (!current()) return
      setSpeakingLevel(0)
      setJaraMood("idle")
      speakingRef.current = false
    }
    synthRef.current = utter
    playbackCleanupRef.current = dispose
    window.speechSynthesis.speak(utter)
  }, [config, stopAudioPlayback])

  const sendInterrupt = useCallback(async () => {
    stopAudioPlayback()
    if (turnAbortRef.current) {
      turnAbortRef.current.abort()
      turnAbortRef.current = null
    }
    setJaraMood("interrupted")
    setStreamingReply("")
    const sid = sessionIdRef.current
    if (sid) {
      try {
        await fetch(`/api/jara/call/${encodeURIComponent(sid)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "interrupt" }),
        })
      } catch {}
    }
    const lifecycle = lifecycleRef.current
    setTimeout(() => {
      if (lifecycle === lifecycleRef.current) setJaraMood((prev) => (prev === "interrupted" ? "listening" : prev))
    }, 650)
  }, [stopAudioPlayback])

  /**
   * Execute a real governed Jara media call turn against `/api/jara/call/[sessionId]`
   * supporting BOTH real audio Blob upload (Whisper STT) and transcript text,
   * optional consented video-frame vision, SSE streaming token deltas, and Piper TTS playback.
   */
  const executeCallTurn = useCallback(
    async (input: { transcript?: string; audioBlob?: Blob; forceSnapshot?: boolean }) => {
      const hasAudio = Boolean(input.audioBlob && input.audioBlob.size > 0)
      const trimmedText = (input.transcript || "").trim()
      if (!hasAudio && !trimmedText) return

      // Barge-in if a previous turn or audio playback is still active
      if (speakingRef.current || turnAbortRef.current) {
        stopAudioPlayback()
        turnAbortRef.current?.abort()
      }

      if (trimmedText) {
        onTranscript?.(trimmedText, true)
        historyRef.current.push({ role: "user", content: trimmedText })
      }

      setJaraMood("thinking")
      setStreamingReply("")
      setConnectionWarning(null)

      const imageDataUrl =
        input.forceSnapshot || (callMode === "video" && cameraOn && visionConsent)
          ? captureCameraFrame()
          : null

      const abort = new AbortController()
      turnAbortRef.current = abort

      const sid = sessionIdRef.current
      const language = config?.voiceLanguage === "en" ? "en" : "bn"

      try {
        if (!sid) {
          throw new Error("Call session not established — tap Reconnect")
        }

        let res: Response
        if (hasAudio && input.audioBlob) {
          const form = new FormData()
          form.append("audio", input.audioBlob, "turn.webm")
          form.append("language", language)
          form.append("stream", "true")
          if (trimmedText) form.append("transcript", trimmedText)
          if (imageDataUrl) form.append("imageDataUrl", imageDataUrl)
          if (callMode === "video" && presentationGuide) form.append("presentationMode", "true")
          res = await fetch(`/api/jara/call/${encodeURIComponent(sid)}?stream=1`, {
            method: "POST",
            headers: { Accept: "text/event-stream" },
            body: form,
            signal: abort.signal,
          })
        } else {
          res = await fetch(`/api/jara/call/${encodeURIComponent(sid)}?stream=1`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: JSON.stringify({
              action: "turn",
              transcript: trimmedText,
              language,
              stream: true,
              presentationMode: callMode === "video" && presentationGuide,
              ...(imageDataUrl ? { imageDataUrl } : {}),
            }),
            signal: abort.signal,
          })
        }

        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}))
          throw new Error(errBody.error || `Call turn failed (${res.status})`)
        }

        const ct = (res.headers.get("content-type") || "").toLowerCase()
        let finalPayload: any = null

        if (ct.includes("text/event-stream") && res.body) {
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ""
          let currentEvent = "message"
          while (true) {
            const { value, done } = await reader.read()
            if (abort.signal.aborted) return
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const frames = buf.split("\n\n")
            buf = frames.pop() ?? ""
            for (const frame of frames) {
              const lines = frame.split("\n")
              currentEvent = "message"
              let dataStr = ""
              for (const line of lines) {
                if (line.startsWith("event:")) currentEvent = line.slice(6).trim()
                else if (line.startsWith("data:")) dataStr += line.slice(5).trim()
              }
              if (!dataStr) continue
              let parsed: any = null
              try { parsed = JSON.parse(dataStr) } catch { continue }
              if (currentEvent === "stt" && parsed?.text) {
                setTranscript(parsed.text)
                if (!trimmedText) {
                  onTranscript?.(parsed.text, true)
                  historyRef.current.push({ role: "user", content: parsed.text })
                }
              } else if (currentEvent === "token" && parsed?.delta) {
                setStreamingReply((prev) => prev + String(parsed.delta))
              } else if (currentEvent === "done") {
                finalPayload = parsed
              } else if (currentEvent === "error") {
                throw new Error(parsed?.error || "Call turn failed")
              }
            }
          }
        } else {
          finalPayload = await res.json()
        }

        if (abort.signal.aborted) return
        if (!finalPayload || !finalPayload.replyText) {
          throw new Error("Empty reply from Jara call session")
        }

        if (finalPayload.session) setSessionInfo(finalPayload.session)
        if (finalPayload.turnMetrics) {
          setLastTurnMetrics({
            sttMs: finalPayload.turnMetrics.sttMs || 0,
            llmMs: finalPayload.turnMetrics.llmMs || 0,
            totalMs: finalPayload.turnMetrics.totalMs || 0,
            sttProvider: finalPayload.turnMetrics.sttProvider || "client-transcript",
            ttsProvider: finalPayload.ttsProvider || "browser-fallback",
            usedVision: Boolean(finalPayload.usedVision),
          })
        }

        const reply = String(finalPayload.replyText)
        setStreamingReply(reply)
        historyRef.current.push({
          role: "assistant",
          content: reply,
          audioBase64: finalPayload.audioBase64 || undefined,
          audioMimeType: finalPayload.audioMimeType || undefined,
        })
        onTranscript?.(reply, false)
        // Mynah owns speech for this turn: the realtime avatar already speaks on
        // its own audio track, so playing a second copy would double the reply.
        if (finalPayload.ttsProvider !== "mynah-realtime") {
          await speak(reply, finalPayload.audioBase64, finalPayload.audioMimeType)
        }
      } catch (e: any) {
        if (abort.signal.aborted || e?.name === "AbortError") return
        setJaraMood("idle")
        const msg = e?.message || "Voice request failed"
        setConnectionWarning(msg)
        toast.error(msg)
      } finally {
        if (turnAbortRef.current === abort) turnAbortRef.current = null
      }
    },
    [
      callMode,
      cameraOn,
      visionConsent,
      presentationGuide,
      config?.voiceLanguage,
      captureCameraFrame,
      onTranscript,
      speak,
      stopAudioPlayback,
    ],
  )

  const attachMediaTracks = useCallback(async (wantVideo: boolean, facing: "user" | "environment") => {
    const lifecycle = lifecycleRef.current
    const request = ++mediaRequestRef.current
    const current = () => lifecycle === lifecycleRef.current && request === mediaRequestRef.current
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: wantVideo ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      })
    } catch {
      if (!current()) throw new Error("Call ended while media was being acquired")
      if (wantVideo) {
        toast.info("Camera unavailable — continuing with audio + Jara full-body office presenter")
        setCameraOn(false)
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      } else {
        throw new Error("Microphone access failed — call requires HTTPS or localhost")
      }
    }
    if (!current()) {
      stream.getTracks().forEach((track) => track.stop())
      throw new Error("Call ended while media was being acquired")
    }
    streamRef.current = stream
    if (videoRef.current && stream.getVideoTracks().length > 0) {
      videoRef.current.srcObject = stream
      videoRef.current.play().catch(() => {})
    }
    return stream
  }, [])

  const createServerSession = useCallback(
    async (mode: "audio" | "video"): Promise<CallSessionInfo> => {
      const lifecycle = lifecycleRef.current
      const res = await fetch("/api/jara/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callType: mode,
          consent: {
            transcription: true,
            recording: false,
            retainTranscript,
          },
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.session?.sessionId) {
        throw new Error(data?.error || "Could not create Jara media call session")
      }
      if (lifecycle !== lifecycleRef.current) {
        // The server already created this session: explicitly end it even if
        // the client closed while the response was in flight.
        void fetch(`/api/jara/call/${encodeURIComponent(data.session.sessionId)}`, { method: "DELETE" }).catch(() => {})
        throw new Error("Call ended while the session was being created")
      }
      sessionIdRef.current = data.session.sessionId
      setSessionInfo(data.session)
      return data.session as CallSessionInfo
    },
    [retainTranscript],
  )

  useEffect(() => {
    if (!voiceReady) return
    let mounted = true
    const lifecycle = ++lifecycleRef.current
    setState("requesting")
    setConnectionWarning(null)

    async function init() {
      try {
        const [stream, session] = await Promise.all([
          attachMediaTracks(callMode === "video" && cameraOn, facingMode),
          createServerSession(callMode),
        ])
        if (!mounted || lifecycle !== lifecycleRef.current) return

        setState("active")
        setJaraMood("listening")

        try {
          const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
          analysisCtxRef.current = ctx
          const src = ctx.createMediaStreamSource(stream)
          const analyser = ctx.createAnalyser()
          analyser.fftSize = 256
          src.connect(analyser)
          analyserRef.current = analyser
        } catch {}

        // If Whisper server STT is NOT configured, enable browser SpeechRecognition as live fallback
        const whisperReady = Boolean(session.providers?.stt?.configured)
        const SR: any = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
        if (!SR || whisperReady) {
          setSrAvailable(Boolean(SR) && !whisperReady)
        } else {
          setSrAvailable(true)
          const rec = new SR()
          rec.continuous = true
          rec.interimResults = true
          rec.lang = config?.voiceLanguage === "bn" || config?.voiceLanguage === "mixed" ? "bn-BD" : "en-US"
          rec.onstart = () => {
            listeningRef.current = true
            setJaraMood("listening")
          }
          rec.onresult = (event: any) => {
            const results = event.results
            let interimText = ""
            let finalText = ""
            for (let i = event.resultIndex; i < results.length; i++) {
              const r = results[i]
              if (r.isFinal) finalText += r[0].transcript
              else interimText += r[0].transcript
            }
            if (interimText) setInterim(interimText)
            if (finalText) {
              setTranscript((prev) => (prev + " " + finalText).trim())
              setInterim("")
              if (speakingRef.current) {
                void sendInterrupt()
              }
              setTimeout(() => {
                if (mounted && lifecycle === lifecycleRef.current && !mutedRef.current && finalText.trim().length > 2) {
                  void executeCallTurn({ transcript: finalText.trim() })
                }
              }, 500)
            }
          }
          rec.onerror = (e: any) => {
            if (e.error === "not-allowed") {
              setError("Microphone permission denied")
              setState("error")
            }
          }
          rec.onend = () => {
            listeningRef.current = false
            if (mounted && lifecycle === lifecycleRef.current && !mutedRef.current) {
              try { rec.start() } catch {}
            }
          }
          recognitionRef.current = rec
          try { rec.start() } catch {}
        }

        setTimeout(() => {
          if (!mounted || lifecycle !== lifecycleRef.current) return
          const greeting =
            callMode === "video"
              ? config?.voiceLanguage === "bn" || config?.voiceLanguage === "mixed"
                ? "নমস্কার! আমি Jara — আপনার AI অ্যাসিস্ট্যান্ট। অফিস প্রেজেন্টেশন ভিডিও কলে যুক্ত হয়েছি। আপনার ফোন একটু দূরে রাখুন যাতে পা থেকে মাথা পর্যন্ত দেখা যায়, আর আপনার পোশাক, হেয়ারস্টাইল বা প্রেজেন্টেশন নিয়ে আমাকে সরাসরি জিজ্ঞাসা করুন।"
                : "Hello! I'm Jara, your AI assistant, joining in full-body office presentation mode. Place your camera at presentation distance so we can talk live about your presentation, attire, and questions."
              : config?.voiceLanguage === "bn" || config?.voiceLanguage === "mixed"
                ? "হ্যালো! আমি Jara — আপনার AI অ্যাসিস্ট্যান্ট। কীভাবে সাহায্য করতে পারি?"
                : "Hello! I'm Jara, your AI assistant. How can I help you today?"
          historyRef.current.push({ role: "assistant", content: greeting })
          onTranscript?.(greeting, false)
          void speak(greeting)
        }, 650)
      } catch (e: any) {
        if (!mounted || lifecycle !== lifecycleRef.current) return
        releaseCallResources()
        setError(e.message || "Microphone/camera access or call session setup failed")
        setState("error")
      }
    }

    init()

    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.getVoices()
      if (window.speechSynthesis.onvoiceschanged !== undefined) {
        window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices()
      }
    }

    return () => {
      mounted = false
      releaseCallResources()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceReady])

  useEffect(() => {
    if (videoRef.current && streamRef.current && cameraOn) {
      videoRef.current.srcObject = streamRef.current
      videoRef.current.play().catch(() => {})
    }
  }, [state, cameraOn])

  /** Push-to-talk / server-STT MediaRecorder capture -> multipart audio upload to Whisper STT */
  const toggleRecordTurn = useCallback(() => {
    if (recordingTurn) {
      try { mediaRecorderRef.current?.stop() } catch {}
      setRecordingTurn(false)
      return
    }
    if (!streamRef.current) {
      toast.error("Microphone stream is not active")
      return
    }
    if (typeof MediaRecorder === "undefined") {
      toast.error("Audio recording is not supported in this browser — use voice recognition or text input below")
      return
    }
    if (speakingRef.current) {
      void sendInterrupt()
    }
    try {
      const audioOnlyStream = new MediaStream(streamRef.current.getAudioTracks())
      const preferredMime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : ""
      const recorder = preferredMime
        ? new MediaRecorder(audioOnlyStream, { mimeType: preferredMime })
        : new MediaRecorder(audioOnlyStream)
      recordedChunksRef.current = []
      const lifecycle = lifecycleRef.current
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunksRef.current.push(ev.data)
      }
      recorder.onstop = () => {
        setRecordingTurn(false)
        const blob = new Blob(recordedChunksRef.current, { type: recorder.mimeType || "audio/webm" })
        recordedChunksRef.current = []
        if (lifecycle === lifecycleRef.current && blob.size > 200) {
          void executeCallTurn({ audioBlob: blob })
        }
      }
      mediaRecorderRef.current = recorder
      recorder.start()
      setRecordingTurn(true)
      setJaraMood("listening")
    } catch (e: any) {
      toast.error(e?.message || "Could not start audio recording")
    }
  }, [recordingTurn, executeCallTurn, sendInterrupt])

  const handleReconnect = useCallback(async () => {
    setState("reconnecting")
    setConnectionWarning(null)
    try {
      const sid = sessionIdRef.current
      if (sid) {
        const res = await fetch(`/api/jara/call/${encodeURIComponent(sid)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "reconnect" }),
        })
        if (res.ok) {
          const data = await res.json()
          if (data.session) setSessionInfo(data.session)
          setState("active")
          setJaraMood("listening")
          toast.success("Reconnected Jara call session")
          return
        }
      }
      await createServerSession(callMode)
      setState("active")
      setJaraMood("listening")
      toast.success("Started fresh Jara call session")
    } catch (e: any) {
      setState("active")
      setConnectionWarning(e?.message || "Reconnect failed")
      toast.error(e?.message || "Reconnect failed")
    }
  }, [callMode, createServerSession])

  const toggleMute = useCallback(() => {
    const next = !muted
    setMuted(next)
    streamRef.current?.getAudioTracks().forEach((t) => (t.enabled = !next))
    const sid = sessionIdRef.current
    if (sid) {
      fetch(`/api/jara/call/${encodeURIComponent(sid)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: next ? "mute" : "unmute" }),
      }).catch(() => {})
    }
    if (next) {
      try { recognitionRef.current?.stop() } catch {}
      setJaraMood("idle")
    } else {
      try { recognitionRef.current?.start() } catch {}
      setJaraMood("listening")
    }
  }, [muted])

  const toggleCamera = useCallback(async () => {
    if (!cameraOn) {
      try {
        setCallMode("video")
        setCameraOn(true)
        await attachMediaTracks(true, facingMode)
      } catch (e: any) {
        setCameraOn(false)
        toast.error(e?.message || "Could not turn on camera")
      }
    } else {
      streamRef.current?.getVideoTracks().forEach((t) => {
        t.enabled = false
        t.stop()
      })
      setCameraOn(false)
    }
  }, [cameraOn, facingMode, attachMediaTracks])

  const flipCamera = useCallback(async () => {
    const nextFacing = facingMode === "user" ? "environment" : "user"
    setFacingMode(nextFacing)
    if (cameraOn && state === "active") {
      try {
        await attachMediaTracks(true, nextFacing)
      } catch {
        toast.error("Could not switch camera")
      }
    }
  }, [facingMode, cameraOn, state, attachMediaTracks])

  const handleAskAboutAppearance = useCallback(() => {
    const promptText =
      config?.voiceLanguage === "en"
        ? "Look at my live presentation camera frame and talk directly with me about my appearance, hairstyle, formal office attire, and full-body framing."
        : "আমার লাইভ প্রেজেন্টেশন ক্যামেরা দেখে সরাসরি আমার চেহারা, চুলের স্টাইল, অফিসের পোশাক এবং পা থেকে মাথা পর্যন্ত ফ্রেমিং কেমন লাগছে তা বলো।"
    setTranscript(promptText)
    void executeCallTurn({ transcript: promptText, forceSnapshot: true })
  }, [config, executeCallTurn])

  const handleSendTyped = useCallback(() => {
    if (!typedInput.trim()) return
    const text = typedInput.trim()
    setTypedInput("")
    setTranscript(text)
    void executeCallTurn({ transcript: text })
  }, [typedInput, executeCallTurn])

  const handleEnd = useCallback(() => {
    setState("ended")
    releaseCallResources()
    onEnd()
  }, [onEnd, releaseCallResources])

  if (state === "idle") {
    return (
      <div className="flex flex-col items-center justify-center py-6 px-6 gap-4 text-center h-full overflow-auto">
        {humanRendererStatus === "fallback" ? (
          <div className="flex flex-col items-center gap-1">
            <JaraOfficeAvatar mood="idle" framing="full-body" size="sm" />
            <span className="text-xs text-amber-700 dark:text-amber-300">SVG office avatar — 3D renderer unavailable on this device</span>
          </div>
        ) : (
          <JaraHumanAvatar mood="idle" size="sm" onRendererStatus={setHumanRendererStatus} />
        )}
        <div className="max-w-lg space-y-2">
          <div className="inline-flex items-center gap-1.5 text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-medium">
            Jara · Clearly Disclosed AI Assistant (Separate from Human WebRTC Calls)
          </div>
          <h4 className="font-semibold text-base">
            {callMode === "video" ? "Jara Full-Body Office Video Call" : "Jara Audio Call"}
          </h4>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {callMode === "video"
              ? "Place your mobile or laptop at presentation distance so your full office outfit is visible head-to-toe. With your explicit consent, live snapshots are analyzed only by an authorized vision model and are never saved to the database."
              : "Starts a governed Jara AI media session with explicit transcription consent, server Whisper STT & Piper TTS when configured (or honest browser fallback), real barge-in interruption, and clean session teardown."}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            size="sm"
            variant={callMode === "audio" ? "default" : "outline"}
            onClick={() => { setCallMode("audio"); setCameraOn(false) }}
          >
            <Mic className="w-3.5 h-3.5 mr-1.5" /> Audio Call
          </Button>
          <Button
            size="sm"
            variant={callMode === "video" ? "default" : "outline"}
            className={callMode === "video" ? "bg-emerald-600 hover:bg-emerald-700 text-white" : ""}
            onClick={() => { setCallMode("video"); setCameraOn(true); setPresentationGuide(true) }}
          >
            <Video className="w-3.5 h-3.5 mr-1.5" /> Office Video Presentation
          </Button>
        </div>
        <div className="w-full max-w-md space-y-2 text-left rounded-xl border p-3 bg-muted/30">
          <label className="flex items-start gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={transcriptionConsent}
              onChange={(e) => setTranscriptionConsent(e.target.checked)}
            />
            <span>
              <b>Explicit transcription consent (required):</b> Allow my microphone speech to be transcribed for this AI call session.
            </span>
          </label>
          <label className="flex items-start gap-2 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={retainTranscript}
              onChange={(e) => setRetainTranscript(e.target.checked)}
            />
            <span>Save text transcript turns in my Jara chat history (camera frames are never saved).</span>
          </label>
          {callMode === "video" && (
            <label className="flex items-start gap-2 text-xs text-muted-foreground cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={visionConsent}
                onChange={(e) => setVisionConsent(e.target.checked)}
              />
              <span>Allow live camera snapshots to be evaluated by the configured vision model for appearance &amp; presentation feedback.</span>
            </label>
          )}
        </div>
        <div className="flex gap-2">
          <Button
            className="bg-emerald-600 hover:bg-emerald-700 text-white"
            disabled={!transcriptionConsent}
            onClick={() => setVoiceReady(true)}
          >
            {callMode === "video" ? "Start Office Video Call" : "Start Audio Call"}
          </Button>
          <Button variant="outline" onClick={onEnd}>Cancel</Button>
        </div>
      </div>
    )
  }

  if (state === "requesting" || state === "reconnecting") {
    return (
      <div className="flex flex-col items-center justify-center py-12 gap-4 h-full">
        <Loader2 className="w-10 h-10 animate-spin text-emerald-500" />
        <p className="text-sm text-muted-foreground">
          {state === "reconnecting"
            ? "Reconnecting Jara AI media session…"
            : `Establishing governed AI call session & requesting ${cameraOn ? "camera & microphone" : "microphone"} permission…`}
        </p>
        <p className="text-xs text-muted-foreground max-w-sm text-center">
          Media permissions require HTTPS or localhost.
        </p>
      </div>
    )
  }

  if (state === "error") {
    return (
      <div className="flex flex-col items-center justify-center py-12 gap-4 px-6 text-center h-full">
        <div className="w-14 h-14 rounded-2xl bg-red-100 dark:bg-red-950 flex items-center justify-center">
          <AlertCircle className="w-7 h-7 text-red-600" />
        </div>
        <p className="text-sm font-medium">Call unavailable</p>
        <p className="text-xs text-muted-foreground max-w-sm">{error}</p>
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() => {
              setError(null)
              setVoiceReady(false)
              setState("idle")
            }}
          >
            Try Again
          </Button>
          <Button size="sm" variant="outline" onClick={handleEnd}>Close</Button>
        </div>
      </div>
    )
  }

  const whisperConfigured = Boolean(sessionInfo?.providers?.stt?.configured)
  const piperConfigured = Boolean(sessionInfo?.providers?.tts?.configured)
  const visionPermitted = Boolean(sessionInfo?.vision?.configured && sessionInfo?.vision?.permitted)

  return (
    <div data-testid="jara-call-stage" className="flex flex-col h-full">
      {/* Honest AI Media Provider & Telemetry Strip */}
      <div className="px-3 py-1.5 border-b border-white/10 bg-slate-950 text-[10px] text-slate-300 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="px-2 py-0.5 rounded-full bg-emerald-600/30 text-emerald-300 font-medium">
            {sessionInfo?.aiIdentity?.displayName || "Jara"} · AI
          </span>
          <span className="px-2 py-0.5 rounded-full bg-white/10">
            STT: {whisperConfigured ? "Whisper Server" : srAvailable ? "Browser Speech" : "Text / Push-to-Talk"}
          </span>
          <span className="px-2 py-0.5 rounded-full bg-white/10">
            TTS: {piperConfigured ? "Piper Server" : "Browser Speech"}
          </span>
          {callMode === "video" && (
            <span
              className={`px-2 py-0.5 rounded-full ${
                visionPermitted ? "bg-violet-600/40 text-violet-200" : "bg-amber-600/30 text-amber-200"
              }`}
              title={sessionInfo?.vision?.blockedReason || undefined}
            >
              Vision: {visionPermitted ? `${sessionInfo?.vision?.provider}/${sessionInfo?.vision?.model}` : "Not Active (Honest Fallback)"}
            </span>
          )}
          {sessionInfo?.livekit?.configured && (
            <span className="px-2 py-0.5 rounded-full bg-sky-600/30 text-sky-200">
              LiveKit SFU
            </span>
          )}
          <span className="px-2 py-0.5 rounded-full bg-white/10">
            {mynah.config ? (
              humanRendererStatus === "fallback" ? "Mynah unavailable · built-in fallback" : "Mynah realtime (photoreal)"
            ) : (
              <>Avatar: {humanRendererStatus === "3d" ? "3D Human (WebGL)" : humanRendererStatus === "loading" ? "3D loading…" : "SVG fallback"}</>
            )}
          </span>
        </div>
        {lastTurnMetrics && (
          <span className="text-slate-400">
            Last turn: {lastTurnMetrics.totalMs}ms (LLM {lastTurnMetrics.llmMs}ms
            {lastTurnMetrics.sttMs ? ` · STT ${lastTurnMetrics.sttMs}ms` : ""})
          </span>
        )}
      </div>

      {/* Recoverable connection banner */}
      {connectionWarning && (
        <div className="px-3 py-1.5 bg-amber-950/90 border-b border-amber-500/40 text-amber-200 text-xs flex items-center justify-between gap-2">
          <span className="truncate">{connectionWarning}</span>
          <Button size="sm" variant="secondary" className="h-6 text-[11px] shrink-0" onClick={handleReconnect}>
            <RefreshCw className="w-3 h-3 mr-1" /> Reconnect
          </Button>
        </div>
      )}

      {/* Main Full-Body Office Presentation Stage */}
      <div className="flex-1 overflow-auto flex flex-col items-center justify-center gap-4 p-4 bg-gradient-to-b from-slate-950 via-slate-900 to-background text-white">
        <div className={`w-full max-w-3xl flex flex-col ${cameraOn ? "md:flex-row" : ""} items-center justify-center gap-4`}>
          {/* Jara Full-Body Formal Office Presenter */}
          <div className="flex flex-col items-center gap-2 max-w-full">
            {config?.avatarStyle === "classic" ? (
              <JaraAvatar
                face={config?.face || "friendly"}
                background={config?.background || "gradient-emerald"}
                theme={config?.theme || "light"}
                mood={jaraMood === "interrupted" ? "listening" : jaraMood}
                speakingLevel={speakingLevel}
                size={220}
                colors={(() => {
                  try {
                    return config?.colors
                      ? JSON.parse(typeof config.colors === "string" ? config.colors : JSON.stringify(config.colors))
                      : null
                  } catch {
                    return null
                  }
                })()}
              />
            ) : humanRendererStatus === "fallback" ? (
              <div className="flex flex-col items-center gap-1">
                <JaraOfficeAvatar
                  mood={jaraMood}
                  speakingLevel={speakingLevel}
                  lowResource={lowResourceAvatar}
                  transcriptionOn={transcriptionConsent && !muted}
                  recordingOn={recordingTurn}
                  visionOn={cameraOn && visionConsent && visionPermitted}
                  framing={framing}
                  size={cameraOn ? "md" : "lg"}
                />
                <span className="text-[10px] text-amber-300/90">SVG office avatar — 3D human renderer unavailable on this device</span>
              </div>
            ) : (
              <JaraHumanAvatar
                mood={jaraMood}
                speakingLevel={speakingLevel}
                size={cameraOn ? "md" : "lg"}
                lowResource={lowResourceAvatar}
                onRendererStatus={setHumanRendererStatus}
                provider={mynah.config ? "mynah" : "local"}
                mynah={
                  mynah.config
                    ? {
                        endpoint: mynah.config.endpoint,
                        slug: mynah.config.slug,
                        token: mynah.config.token,
                        muteRemoteAudio: mynah.config.muteRemoteAudio,
                        chroma: mynah.config.chroma,
                        backgroundUrl: mynah.config.backgroundUrl,
                        requestMic: mynah.config.requestMic,
                      }
                    : null
                }
              />
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-[11px] h-6 px-2 text-slate-300 hover:text-white hover:bg-white/10"
                onClick={() => setFraming((f) => (f === "full-body" ? "upper-body" : "full-body"))}
              >
                <Maximize2 className="w-3 h-3 mr-1" />
                {framing === "full-body" ? "Close-up view" : "Full-body view"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-[11px] h-6 px-2 text-slate-300 hover:text-white hover:bg-white/10"
                onClick={() => setLowResourceAvatar((v) => !v)}
              >
                {lowResourceAvatar ? "Animated avatar" : "Low-resource"}
              </Button>
            </div>
          </div>

          {/* Live User Full-Body Presentation Camera Preview */}
          {cameraOn && (
            <div className="relative w-full max-w-[260px] h-[360px] rounded-2xl overflow-hidden border border-emerald-500/40 bg-black shadow-2xl flex items-center justify-center">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className={`w-full h-full object-cover ${facingMode === "user" ? "scale-x-[-1]" : ""}`}
              />
              {presentationGuide && (
                <div className="pointer-events-none absolute inset-3 rounded-xl border border-dashed border-emerald-400/50 flex flex-col items-center justify-between py-2 text-[10px] text-emerald-200/90">
                  <span className="bg-black/60 px-2 py-0.5 rounded-full">Head top · মাথা</span>
                  <span className="bg-black/50 px-2 py-0.5 rounded-full text-[9px]">Stand back for full-body presentation</span>
                  <span className="bg-black/60 px-2 py-0.5 rounded-full">Shoes / Feet · পা</span>
                </div>
              )}
              <div className="absolute top-2 left-2 right-2 flex items-center justify-between">
                <span className="text-[10px] bg-black/65 text-white px-2 py-0.5 rounded-full">
                  You · {visionConsent && visionPermitted ? "Vision Active" : "Local Preview"}
                </span>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => setPresentationGuide((g) => !g)}
                    className="text-[10px] bg-black/65 text-emerald-300 px-2 py-0.5 rounded-full hover:bg-black/80"
                    title="Toggle head-to-toe framing guide"
                  >
                    {presentationGuide ? "Guide On" : "Guide Off"}
                  </button>
                  <button
                    type="button"
                    onClick={flipCamera}
                    className="p-1 bg-black/65 text-white rounded-full hover:bg-black/80"
                    title="Switch front/back camera"
                  >
                    <RefreshCw className="w-3 h-3" />
                  </button>
                </div>
              </div>
              {visionConsent && (
                <div className="absolute bottom-2 inset-x-2">
                  <Button
                    type="button"
                    size="sm"
                    className="w-full h-7 text-[11px] bg-violet-600/90 hover:bg-violet-700 text-white"
                    onClick={handleAskAboutAppearance}
                  >
                    <Sparkles className="w-3 h-3 mr-1" /> Ask Jara about my look &amp; hairstyle
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Status & Live Streaming Transcript */}
        <div className="text-center space-y-1">
          <h3 className="font-semibold text-base flex items-center justify-center gap-2">
            Jara <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-600 text-white font-bold">AI</span>
            {jaraMood === "speaking" && <Waves className="w-4 h-4 text-emerald-400 animate-pulse" />}
            {jaraMood === "listening" && <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />}
            {jaraMood === "thinking" && <Loader2 className="w-4 h-4 animate-spin text-violet-400" />}
          </h3>
          <p className="text-xs text-slate-300" aria-live="polite">
            {recordingTurn
              ? "Recording voice turn… tap Stop to send to Whisper STT"
              : jaraMood === "listening"
                ? whisperConfigured
                  ? "Tap Record Voice Turn to speak (Whisper STT) or type below"
                  : srAvailable
                    ? "Listening… speak naturally (Bangla • English • Banglish)"
                    : "Type below or tap Ask Jara — speech output & live camera active"
                : jaraMood === "speaking"
                  ? "Jara is speaking… (tap Interrupt or speak to barge in)"
                  : jaraMood === "thinking"
                    ? "Thinking & streaming reply…"
                    : jaraMood === "interrupted"
                      ? "Interrupted — listening for your next turn"
                      : muted
                        ? "Muted"
                        : "Ready"}
          </p>
        </div>

        <div className="w-full max-w-md space-y-2">
          {transcript && (
            <div className="rounded-xl bg-white/10 backdrop-blur p-2.5 text-xs leading-relaxed max-h-20 overflow-auto text-slate-100">
              <span className="font-medium text-emerald-300">You: </span>
              {transcript.slice(-260)}
            </div>
          )}
          {interim && (
            <div className="rounded-xl bg-emerald-950/60 border border-emerald-500/40 p-2.5 text-xs italic text-emerald-200">
              {interim}
            </div>
          )}
          {streamingReply && (
            <div className="rounded-xl bg-violet-950/50 border border-violet-500/30 p-2.5 text-xs leading-relaxed max-h-24 overflow-auto text-violet-100">
              <span className="font-medium text-violet-300">Jara AI: </span>
              {streamingReply}
            </div>
          )}
        </div>
      </div>

      {/* Live text-to-voice fallback input */}
      <div className="px-4 py-2 border-t bg-background flex items-center gap-2">
        <Input
          value={typedInput}
          onChange={(e) => setTypedInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              handleSendTyped()
            }
          }}
          placeholder={
            cameraOn && visionConsent
              ? "Speak or type to ask Jara (sends consented camera frame)…"
              : "Speak or type to talk live with Jara…"
          }
          className="h-9 text-xs rounded-full"
        />
        <Button size="icon" className="h-9 w-9 rounded-full bg-emerald-600 hover:bg-emerald-700" onClick={handleSendTyped}>
          <Send className="w-4 h-4 text-white" />
        </Button>
      </div>

      {/* Call Controls */}
      <div className="p-3 border-t bg-background flex flex-wrap items-center justify-center gap-2.5">
        <Button
          variant={muted ? "destructive" : "secondary"}
          size="icon"
          className="w-11 h-11 rounded-full"
          onClick={toggleMute}
          title={muted ? "Unmute" : "Mute"}
        >
          {muted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
        </Button>
        {whisperConfigured && (
          <Button
            variant={recordingTurn ? "destructive" : "outline"}
            size="sm"
            className="h-11 rounded-full px-3 text-xs"
            onClick={toggleRecordTurn}
            disabled={muted}
            title={recordingTurn ? "Stop & send audio turn to Whisper STT" : "Record voice turn for Whisper STT"}
          >
            {recordingTurn ? (
              <>
                <Square className="w-3.5 h-3.5 mr-1.5 fill-current" /> Send Turn
              </>
            ) : (
              <>
                <Radio className="w-3.5 h-3.5 mr-1.5 text-emerald-500" /> Record Turn
              </>
            )}
          </Button>
        )}
        {(jaraMood === "speaking" || jaraMood === "thinking") && (
          <Button
            variant="outline"
            size="sm"
            className="h-11 rounded-full px-3 text-xs border-amber-500/50 text-amber-600 dark:text-amber-300"
            onClick={() => void sendInterrupt()}
            title="Interrupt Jara (barge-in)"
          >
            <Hand className="w-3.5 h-3.5 mr-1.5" /> Interrupt
          </Button>
        )}
        <Button
          variant={cameraOn ? "default" : "secondary"}
          size="icon"
          className={`w-11 h-11 rounded-full ${cameraOn ? "bg-emerald-600 hover:bg-emerald-700 text-white" : ""}`}
          onClick={toggleCamera}
          title={cameraOn ? "Turn off camera" : "Turn on presentation camera"}
        >
          {cameraOn ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
        </Button>
        {cameraOn && (
          <Button
            variant={visionConsent ? "default" : "outline"}
            size="icon"
            className={`w-11 h-11 rounded-full ${visionConsent ? "bg-violet-600 hover:bg-violet-700 text-white" : ""}`}
            onClick={() => setVisionConsent((v) => !v)}
            title={visionConsent ? "Disable live camera vision analysis" : "Enable live camera vision analysis"}
          >
            <Camera className="w-5 h-5" />
          </Button>
        )}
        <Button
          variant="destructive"
          size="icon"
          className="w-14 h-14 rounded-full shadow-lg"
          onClick={handleEnd}
          title="End call"
        >
          <PhoneOff className="w-6 h-6" />
        </Button>
        <Button
          variant="outline"
          size="icon"
          className="w-11 h-11 rounded-full"
          onClick={() => {
            const last = [...historyRef.current].reverse().find((m) => m.role === "assistant")
            if (last) void speak(last.content, last.audioBase64, last.audioMimeType)
          }}
          title="Replay Jara's last spoken reply"
        >
          <Volume2 className="w-5 h-5" />
        </Button>
      </div>
    </div>
  )
}
