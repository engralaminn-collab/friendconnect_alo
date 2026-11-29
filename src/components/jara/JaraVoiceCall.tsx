"use client"

import { useEffect, useRef, useState, useCallback } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Mic, MicOff, PhoneOff, Volume2, Loader2, AlertCircle, Waves,
  Video, VideoOff, Camera, Sparkles, Maximize2, Send, RefreshCw,
} from "lucide-react"
import { JaraAvatar } from "./JaraAvatar"
import { JaraOfficeAvatar } from "./JaraOfficeAvatar"
import { toast } from "sonner"

type CallState = "idle" | "requesting" | "active" | "ended" | "error"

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
  const [visionConsent, setVisionConsent] = useState(initialMode === "video")
  const [lowResourceAvatar, setLowResourceAvatar] = useState(false)
  const [framing, setFraming] = useState<"full-body" | "upper-body">("full-body")
  const [jaraMood, setJaraMood] = useState<"idle" | "listening" | "speaking" | "thinking">("idle")
  const [speakingLevel, setSpeakingLevel] = useState(0)
  const [transcript, setTranscript] = useState("")
  const [interim, setInterim] = useState("")
  const [typedInput, setTypedInput] = useState("")
  const [srAvailable, setSrAvailable] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const recognitionRef = useRef<any>(null)
  const synthRef = useRef<SpeechSynthesisUtterance | null>(null)
  const listeningRef = useRef(true)
  const historyRef = useRef<{ role: string; content: string }[]>([])
  const speakingRef = useRef(false)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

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

  const speak = useCallback(async (text: string, audioBase64?: string, audioMimeType?: string) => {
    if (!text && !audioBase64) return
    if (audioRef.current) {
      try { audioRef.current.pause() } catch {}
      audioRef.current = null
    }
    if (typeof window !== "undefined" && window.speechSynthesis?.speaking) {
      window.speechSynthesis.cancel()
    }

    setJaraMood("speaking")
    speakingRef.current = true

    if (audioBase64) {
      try {
        const audio = new Audio(`data:${audioMimeType || "audio/mpeg"};base64,${audioBase64}`)
        audioRef.current = audio
        let rafId = 0
        let audioCtx: AudioContext | null = null
        try {
          const Ctx = window.AudioContext || (window as any).webkitAudioContext
          audioCtx = new Ctx()
          const source = audioCtx.createMediaElementSource(audio)
          const analyser = audioCtx.createAnalyser()
          analyser.fftSize = 128
          source.connect(analyser)
          analyser.connect(audioCtx.destination)
          const freq = new Uint8Array(analyser.frequencyBinCount)
          const tick = () => {
            if (!speakingRef.current) return
            analyser.getByteFrequencyData(freq)
            const level = Math.min(1, freq.reduce((a, b) => a + b, 0) / (freq.length * 140))
            setSpeakingLevel(level)
            rafId = requestAnimationFrame(tick)
          }
          rafId = requestAnimationFrame(tick)
        } catch {}

        const cleanup = (nextMood: "listening" | "idle") => {
          if (rafId) cancelAnimationFrame(rafId)
          if (audioCtx) audioCtx.close().catch(() => {})
          audioRef.current = null
          setSpeakingLevel(0)
          setJaraMood(nextMood)
          speakingRef.current = false
          if (nextMood === "listening") {
            try { recognitionRef.current?.start() } catch {}
          }
        }
        audio.onended = () => cleanup("listening")
        audio.onerror = () => cleanup("idle")
        await audio.play()
        return
      } catch {
        // Fallback to browser speechSynthesis
      }
    }

    if (typeof window === "undefined" || !window.speechSynthesis) {
      setSpeakingLevel(0)
      setJaraMood("listening")
      speakingRef.current = false
      return
    }

    const voices = window.speechSynthesis.getVoices()
    let voice: SpeechSynthesisVoice | null = null
    const lang = config?.voiceLanguage || "bn"
    if (lang === "bn") {
      voice =
        voices.find(
          (v) =>
            v.lang.toLowerCase().includes("bn") ||
            v.name.toLowerCase().includes("bengali") ||
            v.name.toLowerCase().includes("bangla"),
        ) || null
    }
    if (!voice) voice = voices.find((v) => v.lang.startsWith("en")) || voices[0] || null

    const utter = new SpeechSynthesisUtterance(text)
    if (voice) utter.voice = voice
    utter.rate = Number(config?.speakingSpeed) || 1.0
    utter.pitch = Number(config?.pitch) || 1.0
    utter.lang = lang === "bn" ? "bn-BD" : "en-US"

    const lvlInterval = setInterval(() => {
      setSpeakingLevel(0.28 + Math.random() * 0.72)
    }, 110)

    utter.onboundary = () => setSpeakingLevel(0.85)
    utter.onend = () => {
      clearInterval(lvlInterval)
      setSpeakingLevel(0)
      setJaraMood("listening")
      speakingRef.current = false
      try { recognitionRef.current?.start() } catch {}
    }
    utter.onerror = () => {
      clearInterval(lvlInterval)
      setSpeakingLevel(0)
      setJaraMood("idle")
      speakingRef.current = false
    }

    synthRef.current = utter
    window.speechSynthesis.speak(utter)
  }, [config])

  const sendToJara = useCallback(async (text: string, forceSnapshot = false) => {
    if (!text.trim()) return
    onTranscript?.(text, true)
    historyRef.current.push({ role: "user", content: text })
    setJaraMood("thinking")

    const imageDataUrl = (forceSnapshot || (callMode === "video" && cameraOn && visionConsent))
      ? captureCameraFrame()
      : null

    try {
      const res = await fetch("/api/jara/voice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transcript: text,
          callMode,
          presentationMode: callMode === "video" && presentationGuide,
          ...(imageDataUrl ? { imageDataUrl } : {}),
        }),
      })
      const data = await res.json()
      if (res.ok && data.reply) {
        historyRef.current.push({ role: "assistant", content: data.reply })
        onTranscript?.(data.reply, false)
        await speak(data.reply, data.audioBase64, data.audioMimeType)
      } else {
        throw new Error(data.error || "Voice reply failed")
      }
    } catch (e: any) {
      setJaraMood("idle")
      toast.error(e.message || "Voice request failed")
    }
  }, [speak, onTranscript, callMode, cameraOn, visionConsent, presentationGuide, captureCameraFrame])

  const attachMediaTracks = useCallback(async (wantVideo: boolean, facing: "user" | "environment") => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: wantVideo ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      })
    } catch {
      if (wantVideo) {
        toast.info("Camera unavailable — continuing with audio + Jara full-body office presenter")
        setCameraOn(false)
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      } else {
        throw new Error("Microphone access failed — call requires HTTPS or localhost")
      }
    }
    streamRef.current = stream
    if (videoRef.current && stream.getVideoTracks().length > 0) {
      videoRef.current.srcObject = stream
      videoRef.current.play().catch(() => {})
    }
    return stream
  }, [])

  useEffect(() => {
    if (!voiceReady) return
    let mounted = true
    setState("requesting")

    async function init() {
      try {
        const stream = await attachMediaTracks(callMode === "video" && cameraOn, facingMode)
        if (!mounted) return
        setState("active")
        setJaraMood("listening")

        try {
          const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
          const src = ctx.createMediaStreamSource(stream)
          const analyser = ctx.createAnalyser()
          analyser.fftSize = 256
          src.connect(analyser)
          analyserRef.current = analyser
        } catch {}

        const SR: any = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
        if (!SR) {
          // Graceful fallback: stay active with text + live camera presentation + TTS playback!
          setSrAvailable(false)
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
                if (audioRef.current) {
                  try { audioRef.current.pause() } catch {}
                  audioRef.current = null
                }
                window.speechSynthesis?.cancel()
                setSpeakingLevel(0)
                speakingRef.current = false
              }
              setTimeout(() => {
                if (finalText.trim().length > 2) {
                  sendToJara(finalText.trim())
                }
              }, 600)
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
            if (mounted && !muted) {
              try { rec.start() } catch {}
            }
          }
          recognitionRef.current = rec
          try { rec.start() } catch {}
        }

        setTimeout(() => {
          if (!mounted) return
          const greeting =
            callMode === "video"
              ? config?.voiceLanguage === "bn" || config?.voiceLanguage === "mixed"
                ? "নমস্কার! আমি Jara — আপনার অফিস প্রেজেন্টেশন ভিডিও কলে যুক্ত হয়েছি। আপনার ফোন একটু দূরে রাখুন যাতে পা থেকে মাথা পর্যন্ত দেখা যায়, আর আপনার পোশাক, হেয়ারস্টাইল বা প্রেজেন্টেশন নিয়ে আমাকে সরাসরি জিজ্ঞাসা করুন!"
                : "Hello! I'm Jara in full-body office presentation mode. Set your phone at presentation distance so we can talk live about your appearance, hairstyle, formal office attire, and delivery!"
              : config?.voiceLanguage === "bn" || config?.voiceLanguage === "mixed"
                ? "হ্যালো! আমি Jara — তোমার AI বন্ধু। কীভাবে সাহায্য করতে পারি?"
                : "Hello! I'm Jara — your AI assistant. How can I help you today?"
          historyRef.current.push({ role: "assistant", content: greeting })
          onTranscript?.(greeting, false)
          speak(greeting)
        }, 700)
      } catch (e: any) {
        if (!mounted) return
        setError(e.message || "Microphone/camera access failed — call requires HTTPS or localhost")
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
      listeningRef.current = false
      try { recognitionRef.current?.stop() } catch {}
      try { audioRef.current?.pause() } catch {}
      audioRef.current = null
      try { window.speechSynthesis?.cancel() } catch {}
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
  }, [voiceReady])

  // Sync video element when camera stream is active
  useEffect(() => {
    if (videoRef.current && streamRef.current && cameraOn) {
      videoRef.current.srcObject = streamRef.current
      videoRef.current.play().catch(() => {})
    }
  }, [state, cameraOn])

  const toggleMute = useCallback(() => {
    const next = !muted
    setMuted(next)
    streamRef.current?.getAudioTracks().forEach((t) => (t.enabled = !next))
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
    sendToJara(promptText, true)
  }, [config, sendToJara])

  const handleSendTyped = useCallback(() => {
    if (!typedInput.trim()) return
    const text = typedInput.trim()
    setTypedInput("")
    setTranscript(text)
    sendToJara(text)
  }, [typedInput, sendToJara])

  const handleEnd = useCallback(() => {
    setState("ended")
    try { recognitionRef.current?.stop() } catch {}
    try { audioRef.current?.pause() } catch {}
    audioRef.current = null
    try { window.speechSynthesis?.cancel() } catch {}
    streamRef.current?.getTracks().forEach((t) => t.stop())
    onEnd()
  }, [onEnd])

  if (state === "idle") {
    return (
      <div className="flex flex-col items-center justify-center py-8 px-6 gap-4 text-center h-full overflow-auto">
        <JaraOfficeAvatar mood="idle" framing="full-body" size="sm" />
        <div className="max-w-lg space-y-2">
          <h4 className="font-semibold text-base">
            {callMode === "video" ? "Jara Full-Body Office Video Call" : "Jara Audio Call"}
          </h4>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {callMode === "video"
              ? "Place your mobile or laptop at presentation distance so your full office outfit is visible head-to-toe. With your consent, live camera snapshots can be shared with the configured vision model so Jara can converse directly about your appearance, hairstyle, formal attire, and posture. Camera frames are never saved to the database."
              : "Your browser or configured speech server handles microphone audio and speech playback. Recognized transcripts and Jara replies are saved to your Jara chat history."}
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
            onClick={() => { setCallMode("video"); setCameraOn(true); setPresentationGuide(true); setVisionConsent(true) }}
          >
            <Video className="w-3.5 h-3.5 mr-1.5" /> Office Video Presentation
          </Button>
        </div>
        {callMode === "video" && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={visionConsent}
              onChange={(e) => setVisionConsent(e.target.checked)}
            />
            <span>Allow Jara to see live camera frames to comment on appearance, hairstyle &amp; office attire</span>
          </label>
        )}
        <div className="flex gap-2">
          <Button className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => setVoiceReady(true)}>
            {callMode === "video" ? "Start Office Video Call" : "Start Audio Call"}
          </Button>
          <Button variant="outline" onClick={onEnd}>Cancel</Button>
        </div>
      </div>
    )
  }

  if (state === "requesting") {
    return (
      <div className="flex flex-col items-center justify-center py-12 gap-4 h-full">
        <Loader2 className="w-10 h-10 animate-spin text-emerald-500" />
        <p className="text-sm text-muted-foreground">
          Requesting {cameraOn ? "camera & microphone" : "microphone"} permission…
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
        <Button variant="outline" onClick={handleEnd}>Close</Button>
      </div>
    )
  }

  return (
    <div data-testid="jara-call-stage" className="flex flex-col h-full">
      {/* Main Full-Body Office Presentation Stage */}
      <div className="flex-1 overflow-auto flex flex-col items-center justify-center gap-4 p-4 bg-gradient-to-b from-slate-950 via-slate-900 to-background text-white">
        <div className={`w-full max-w-3xl flex flex-col ${cameraOn ? "md:flex-row" : ""} items-center justify-center gap-4`}>
          {/* Jara Full-Body Formal Office Presenter */}
          <div className="flex flex-col items-center gap-2">
            {config?.avatarStyle === "classic" ? (
              <JaraAvatar
                face={config?.face || "friendly"}
                background={config?.background || "gradient-emerald"}
                theme={config?.theme || "light"}
                mood={jaraMood}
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
            ) : (
              <JaraOfficeAvatar
                mood={jaraMood}
                speakingLevel={speakingLevel}
                lowResource={lowResourceAvatar}
                transcriptionOn={voiceReady && !muted && srAvailable}
                recordingOn={false}
                visionOn={cameraOn && visionConsent}
                framing={framing}
                size={cameraOn ? "md" : "lg"}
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
              {/* Head-to-Toe Distant Presentation Framing Guide */}
              {presentationGuide && (
                <div className="pointer-events-none absolute inset-3 rounded-xl border border-dashed border-emerald-400/50 flex flex-col items-center justify-between py-2 text-[10px] text-emerald-200/90">
                  <span className="bg-black/60 px-2 py-0.5 rounded-full">Head top · মাথা</span>
                  <span className="bg-black/50 px-2 py-0.5 rounded-full text-[9px]">Stand back for full-body presentation</span>
                  <span className="bg-black/60 px-2 py-0.5 rounded-full">Shoes / Feet · পা</span>
                </div>
              )}
              <div className="absolute top-2 left-2 right-2 flex items-center justify-between">
                <span className="text-[10px] bg-black/65 text-white px-2 py-0.5 rounded-full">
                  You · {visionConsent ? "Vision Active" : "Local Preview"}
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

        {/* Status & Live Transcript */}
        <div className="text-center space-y-1">
          <h3 className="font-semibold text-base flex items-center justify-center gap-2">
            Jara <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-600 text-white font-bold">AI</span>
            {jaraMood === "speaking" && <Waves className="w-4 h-4 text-emerald-400 animate-pulse" />}
            {jaraMood === "listening" && <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />}
            {jaraMood === "thinking" && <Loader2 className="w-4 h-4 animate-spin text-violet-400" />}
          </h3>
          <p className="text-xs text-slate-300">
            {jaraMood === "listening"
              ? srAvailable
                ? "Listening… speak naturally (Bangla • English • Banglish)"
                : "Type below or tap Ask Jara — speech output & live camera active"
              : jaraMood === "speaking"
                ? "Jara is speaking… (speak to interrupt)"
                : jaraMood === "thinking"
                  ? "Thinking…"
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
        </div>
      </div>

      {/* Live text-to-voice fallback input (works on every browser even without SpeechRecognition) */}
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
              ? "Speak or type to ask Jara (sends live camera frame)…"
              : "Speak or type to talk live with Jara…"
          }
          className="h-9 text-xs rounded-full"
        />
        <Button size="icon" className="h-9 w-9 rounded-full bg-emerald-600 hover:bg-emerald-700" onClick={handleSendTyped}>
          <Send className="w-4 h-4 text-white" />
        </Button>
      </div>

      {/* Call Controls */}
      <div className="p-3 border-t bg-background flex items-center justify-center gap-3">
        <Button
          variant={muted ? "destructive" : "secondary"}
          size="icon"
          className="w-11 h-11 rounded-full"
          onClick={toggleMute}
          title={muted ? "Unmute" : "Mute"}
        >
          {muted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
        </Button>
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
            if (last) speak(last.content)
          }}
          title="Replay Jara's last spoken reply"
        >
          <Volume2 className="w-5 h-5" />
        </Button>
      </div>
    </div>
  )
}
