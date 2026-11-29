"use client"

import { useEffect, useState } from "react"

export type JaraOfficeMood = "idle" | "listening" | "thinking" | "speaking" | "interrupted"

export interface JaraOfficeAvatarProps {
  mood?: JaraOfficeMood
  /** Normalized 0..1 audio amplitude from AnalyserNode or TTS envelope for lip-sync. */
  speakingLevel?: number
  /** Disable SVG motion/animations for low-resource devices or user preference. */
  lowResource?: boolean
  /** Display explicit transcription/recording consent badges. */
  transcriptionOn?: boolean
  recordingOn?: boolean
  /** Responsive size preset. */
  size?: "sm" | "md" | "lg"
  className?: string
}

const SIZE_PX: Record<"sm" | "md" | "lg", number> = {
  sm: 160,
  md: 240,
  lg: 320,
}

/**
 * Professional office-style upper-body avatar for Jara AI calling.
 *
 * - Clear visible "Jara · AI Assistant" identity badge (never impersonates a human).
 * - Voice/amplitude-driven lip sync when speaking, natural blink & idle cadence.
 * - Honors `prefers-reduced-motion` and explicit `lowResource` fallback mode.
 * - Accessible (`role="img"`, live status announcement).
 */
export function JaraOfficeAvatar({
  mood = "idle",
  speakingLevel = 0,
  lowResource = false,
  transcriptionOn = false,
  recordingOn = false,
  size = "md",
  className = "",
}: JaraOfficeAvatarProps) {
  const [reducedMotion, setReducedMotion] = useState(false)
  const [blinking, setBlinking] = useState(false)

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setReducedMotion(mq.matches)
    sync()
    mq.addEventListener?.("change", sync)
    return () => mq.removeEventListener?.("change", sync)
  }, [])

  const staticMode = lowResource || reducedMotion

  // Natural blink interval when animations are active
  useEffect(() => {
    if (staticMode) return
    let openTimer: ReturnType<typeof setTimeout> | null = null
    const interval = setInterval(() => {
      setBlinking(true)
      openTimer = setTimeout(() => setBlinking(false), 140)
    }, 3800)
    return () => {
      clearInterval(interval)
      if (openTimer) clearTimeout(openTimer)
    }
  }, [staticMode])

  const clampedLevel = Math.max(0, Math.min(1, speakingLevel))
  const mouthOpen = mood === "speaking" ? (staticMode ? 5 : 3 + clampedLevel * 12) : mood === "listening" ? 2.5 : 1.5
  const headTilt = staticMode ? 0 : mood === "listening" ? -2.5 : mood === "thinking" ? 2 : 0
  const px = SIZE_PX[size]

  const statusLabel =
    mood === "speaking"
      ? "Jara AI is speaking"
      : mood === "listening"
        ? "Jara AI is listening"
        : mood === "thinking"
          ? "Jara AI is thinking"
          : mood === "interrupted"
            ? "Jara AI paused for your input"
            : "Jara AI is ready"

  return (
    <div
      data-testid="jara-office-avatar"
      data-mood={mood}
      data-low-resource={String(staticMode)}
      className={`relative flex flex-col items-center select-none ${className}`}
    >
      {/* Clear AI identity & consent bar */}
      <div className="mb-2 flex flex-wrap items-center justify-center gap-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600/90 text-white px-2.5 py-0.5 font-medium shadow-sm">
          <span
            className={`w-1.5 h-1.5 rounded-full bg-emerald-200 ${!staticMode && mood === "speaking" ? "animate-ping" : ""}`}
          />
          Jara · AI Assistant
        </span>
        {transcriptionOn && (
          <span className="rounded-full bg-sky-600/85 text-white px-2 py-0.5 font-medium">
            Transcription On
          </span>
        )}
        {recordingOn && (
          <span className="rounded-full bg-rose-600/90 text-white px-2 py-0.5 font-medium">
            Recording (Consented)
          </span>
        )}
      </div>

      {/* Professional office frame */}
      <div
        role="img"
        aria-label={statusLabel}
        style={{ width: px, height: px }}
        className="relative rounded-2xl overflow-hidden border border-white/15 bg-gradient-to-b from-slate-800 via-slate-900 to-slate-950 shadow-xl"
      >
        {/* Subtle studio office backdrop */}
        <svg
          viewBox="0 0 240 240"
          width="100%"
          height="100%"
          xmlns="http://www.w3.org/2000/svg"
          className="block"
        >
          <defs>
            <linearGradient id="jaraOfficeBg" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#1e293b" />
              <stop offset="100%" stopColor="#0f172a" />
            </linearGradient>
            <linearGradient id="jaraBlazer" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#1e3a5f" />
              <stop offset="100%" stopColor="#0f2340" />
            </linearGradient>
            <radialGradient id="jaraGlow" cx="50%" cy="38%" r="45%">
              <stop offset="0%" stopColor="#10b981" stopOpacity={mood === "speaking" ? "0.24" : "0.10"} />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
            </radialGradient>
          </defs>

          <rect width="240" height="240" fill="url(#jaraOfficeBg)" />
          {/* Soft architectural office window lines */}
          <rect x="18" y="18" width="60" height="84" rx="4" fill="#334155" opacity="0.22" />
          <rect x="162" y="18" width="60" height="84" rx="4" fill="#334155" opacity="0.18" />
          <circle cx="120" cy="96" r="96" fill="url(#jaraGlow)" />

          {/* Audio pulse ring around shoulders when speaking/thinking */}
          {!staticMode && (mood === "speaking" || mood === "thinking") && (
            <circle
              cx="120"
              cy="92"
              r={54 + clampedLevel * 10}
              fill="none"
              stroke={mood === "thinking" ? "#38bdf8" : "#10b981"}
              strokeOpacity="0.35"
              strokeWidth="2"
            />
          )}

          {/* Upper-body professional office blazer & collared blouse */}
          <path
            d="M44 240 C48 182, 76 164, 120 164 C164 164, 192 182, 196 240 Z"
            fill="url(#jaraBlazer)"
          />
          <path d="M98 164 L120 206 L142 164 Z" fill="#f8fafc" />
          <path d="M92 164 L112 206 L102 214 L82 174 Z" fill="#172e4d" />
          <path d="M148 164 L128 206 L138 214 L158 174 Z" fill="#172e4d" />
          {/* Subtle emerald lapel pin (AI brand cue) */}
          <circle cx="146" cy="194" r="3.5" fill="#10b981" />

          {/* Neck */}
          <rect x="108" y="138" width="24" height="30" rx="10" fill="#e6b89c" />

          {/* Head group with gentle tilt */}
          <g transform={`rotate(${headTilt} 120 96)`}>
            {/* Hair silhouette */}
            <path
              d="M72 96 C70 50, 92 34, 120 34 C148 34, 170 50, 168 96 C168 124, 162 142, 152 146 L88 146 C78 142, 72 124, 72 96 Z"
              fill="#1f2937"
            />
            {/* Face */}
            <ellipse cx="120" cy="96" rx="38" ry="45" fill="#f0c7ad" />
            {/* Side hair framing */}
            <path
              d="M82 88 C84 56, 102 44, 122 44 C142 44, 156 58, 158 88 C150 68, 138 58, 120 58 C100 58, 90 68, 82 88 Z"
              fill="#1f2937"
            />
            {/* Eyebrows */}
            <path d="M96 81 Q104 77 112 80" stroke="#1f2937" strokeWidth="2.4" fill="none" strokeLinecap="round" />
            <path d="M128 80 Q136 77 144 81" stroke="#1f2937" strokeWidth="2.4" fill="none" strokeLinecap="round" />

            {/* Eyes with natural blink */}
            {blinking ? (
              <>
                <line x1="98" y1="92" x2="110" y2="92" stroke="#1f2937" strokeWidth="2.2" strokeLinecap="round" />
                <line x1="130" y1="92" x2="142" y2="92" stroke="#1f2937" strokeWidth="2.2" strokeLinecap="round" />
              </>
            ) : (
              <>
                <circle cx="104" cy="92" r="4.2" fill="#1e293b" />
                <circle cx="136" cy="92" r="4.2" fill="#1e293b" />
                <circle cx="105.5" cy="90.5" r="1.4" fill="#ffffff" />
                <circle cx="137.5" cy="90.5" r="1.4" fill="#ffffff" />
              </>
            )}

            {/* Subtle nose */}
            <path d="M120 96 L118 106 Q120 108 122 106" stroke="#c89578" strokeWidth="1.6" fill="none" strokeLinecap="round" />

            {/* Voice-synced mouth */}
            {mouthOpen <= 3 ? (
              <path
                d="M108 118 Q120 125 132 118"
                stroke="#9f4f4b"
                strokeWidth="2.6"
                fill="none"
                strokeLinecap="round"
              />
            ) : (
              <ellipse
                cx="120"
                cy="120"
                rx={11}
                ry={Math.min(9, mouthOpen / 2)}
                fill="#7f1d1d"
                stroke="#9f4f4b"
                strokeWidth="1.8"
              />
            )}
          </g>
        </svg>

        {/* Bottom subtle state pill */}
        <div className="absolute bottom-2 inset-x-2 flex items-center justify-between rounded-lg bg-black/50 backdrop-blur px-2.5 py-1 text-[11px] text-slate-200">
          <span aria-live="polite">{statusLabel}</span>
          {staticMode && <span className="text-[10px] text-amber-300">Low-resource</span>}
        </div>
      </div>
    </div>
  )
}
