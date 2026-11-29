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
  /** Display camera vision active indicator when user consents to live visual analysis. */
  visionOn?: boolean
  /** Framing mode: full-body head-to-toe office presenter (default) or upper-body close-up. */
  framing?: "full-body" | "upper-body"
  /** Responsive size preset. */
  size?: "sm" | "md" | "lg"
  className?: string
}

const UPPER_SIZE_PX: Record<"sm" | "md" | "lg", { w: number; h: number }> = {
  sm: { w: 160, h: 160 },
  md: { w: 240, h: 240 },
  lg: { w: 320, h: 320 },
}

const FULL_SIZE_PX: Record<"sm" | "md" | "lg", { w: number; h: number }> = {
  sm: { w: 170, h: 280 },
  md: { w: 220, h: 360 },
  lg: { w: 260, h: 420 },
}

/**
 * Professional office-style full-body (head-to-toe) & upper-body presenter avatar for Jara AI calling.
 *
 * - Clear visible "Jara · AI Assistant" identity badge (never impersonates a human).
 * - Full-body office presentation posture (tailored blazer, collared blouse, formal trousers,
 *   office shoes, standing in a modern office studio with subtle perspective floor & whiteboard).
 * - Voice/amplitude-driven lip sync & expressive presentation hand gestures when speaking,
 *   plus natural blink & idle cadence.
 * - Honors `prefers-reduced-motion` and explicit `lowResource` fallback mode.
 */
export function JaraOfficeAvatar({
  mood = "idle",
  speakingLevel = 0,
  lowResource = false,
  transcriptionOn = false,
  recordingOn = false,
  visionOn = false,
  framing = "full-body",
  size = "md",
  className = "",
}: JaraOfficeAvatarProps) {
  const [reducedMotion, setReducedMotion] = useState(false)
  const [blinking, setBlinking] = useState(false)
  const [breathPhase, setBreathPhase] = useState(0)
  const [smoothedLevel, setSmoothedLevel] = useState(0)

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setReducedMotion(mq.matches)
    sync()
    mq.addEventListener?.("change", sync)
    return () => mq.removeEventListener?.("change", sync)
  }, [])

  const staticMode = lowResource || reducedMotion

  // Smooth lip-sync envelope so rapid audio amplitude changes animate naturally without jitter.
  useEffect(() => {
    const target = Math.max(0, Math.min(1, speakingLevel))
    if (staticMode) {
      setSmoothedLevel(mood === "speaking" ? 0.45 : 0)
      return
    }
    setSmoothedLevel((prev) => prev * 0.42 + target * 0.58)
  }, [speakingLevel, mood, staticMode])

  // Subtle idle breathing & periodic natural blink (completely disabled under reduced-motion / low-resource).
  useEffect(() => {
    if (staticMode) {
      setBreathPhase(0)
      return
    }
    let openTimer: ReturnType<typeof setTimeout> | null = null
    const blinkInterval = setInterval(() => {
      setBlinking(true)
      openTimer = setTimeout(() => setBlinking(false), 140)
    }, 3800)
    let tick = 0
    const breathInterval = setInterval(() => {
      tick = (tick + 1) % 8
      setBreathPhase(Math.sin((tick / 8) * Math.PI * 2))
    }, 450)
    return () => {
      clearInterval(blinkInterval)
      clearInterval(breathInterval)
      if (openTimer) clearTimeout(openTimer)
    }
  }, [staticMode])

  const clampedLevel = Math.max(0, Math.min(1, smoothedLevel))
  const mouthOpen =
    mood === "speaking"
      ? staticMode
        ? 4.5
        : 2.8 + clampedLevel * 10
      : mood === "listening"
        ? 2.2
        : mood === "interrupted"
          ? 2.0
          : 1.4
  const headTilt = staticMode
    ? 0
    : mood === "listening"
      ? -2.5
      : mood === "thinking"
        ? 2.2
        : mood === "interrupted"
          ? -1.2
          : breathPhase * 0.4
  const torsoBreathY = staticMode ? 0 : breathPhase * 1.1
  const gestureLift = staticMode ? 0 : mood === "speaking" ? clampedLevel * 14 : mood === "listening" ? 3 : 0
  const dims = framing === "full-body" ? FULL_SIZE_PX[size] : UPPER_SIZE_PX[size]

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
      data-framing={framing}
      data-low-resource={String(staticMode)}
      className={`relative flex flex-col items-center select-none ${className}`}
    >
      {/* Clear AI identity & consent bar */}
      <div className="mb-2 flex flex-wrap items-center justify-center gap-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600/90 text-white px-2.5 py-0.5 font-medium shadow-sm">
          <span
            className={`w-1.5 h-1.5 rounded-full bg-emerald-200 ${!staticMode && mood === "speaking" ? "animate-ping" : ""}`}
          />
          Jara · AI Presenter
        </span>
        {framing === "full-body" && (
          <span className="rounded-full bg-slate-700/90 text-slate-100 px-2 py-0.5 font-medium">
            Office Full-Body
          </span>
        )}
        {visionOn && (
          <span className="rounded-full bg-violet-600/90 text-white px-2 py-0.5 font-medium">
            Camera Vision On
          </span>
        )}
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

      {/* Professional office stage frame (responsive on mobile & desktop, never clips) */}
      <div
        role="img"
        aria-label={statusLabel}
        style={{ width: `min(100%, ${dims.w}px)`, maxWidth: "100%" }}
        className={`relative rounded-2xl overflow-hidden border border-white/15 bg-gradient-to-b from-slate-800 via-slate-900 to-slate-950 shadow-2xl ${
          framing === "full-body" ? "aspect-[280/460]" : "aspect-square"
        }`}
      >
        {framing === "full-body" ? (
          <svg
            viewBox="0 0 280 460"
            width="100%"
            height="100%"
            xmlns="http://www.w3.org/2000/svg"
            className="block"
          >
            <defs>
              <linearGradient id="jaraStudioWall" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#1e293b" />
                <stop offset="72%" stopColor="#0f172a" />
                <stop offset="100%" stopColor="#090d16" />
              </linearGradient>
              <linearGradient id="jaraStudioFloor" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#1e293b" />
                <stop offset="100%" stopColor="#0b1120" />
              </linearGradient>
              <linearGradient id="jaraSuitFull" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#1e3a5f" />
                <stop offset="100%" stopColor="#0f2340" />
              </linearGradient>
              <linearGradient id="jaraTrousers" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#162a47" />
                <stop offset="100%" stopColor="#0c192d" />
              </linearGradient>
              <radialGradient id="jaraStageGlow" cx="50%" cy="28%" r="48%">
                <stop offset="0%" stopColor="#10b981" stopOpacity={mood === "speaking" ? "0.24" : "0.10"} />
                <stop offset="100%" stopColor="#10b981" stopOpacity="0" />
              </radialGradient>
            </defs>

            {/* Office Studio Wall */}
            <rect width="280" height="352" fill="url(#jaraStudioWall)" />
            {/* Panoramic office glass window left */}
            <rect x="14" y="20" width="66" height="190" rx="5" fill="#334155" opacity="0.28" />
            <line x1="47" y1="20" x2="47" y2="210" stroke="#64748b" strokeOpacity="0.25" strokeWidth="1.5" />
            <line x1="14" y1="110" x2="80" y2="110" stroke="#64748b" strokeOpacity="0.25" strokeWidth="1.5" />

            {/* Executive presentation screen / board right */}
            <rect x="192" y="34" width="74" height="106" rx="6" fill="#0f172a" stroke="#334155" strokeWidth="1.5" />
            <rect x="200" y="46" width="38" height="5" rx="2" fill="#10b981" opacity="0.7" />
            <rect x="200" y="58" width="56" height="4" rx="2" fill="#475569" opacity="0.7" />
            <rect x="200" y="68" width="48" height="4" rx="2" fill="#475569" opacity="0.55" />
            <rect x="200" y="84" width="12" height="36" rx="2" fill="#10b981" opacity="0.45" />
            <rect x="218" y="94" width="12" height="26" rx="2" fill="#38bdf8" opacity="0.45" />
            <rect x="236" y="76" width="12" height="44" rx="2" fill="#a78bfa" opacity="0.45" />

            {/* Office Floor & Perspective Baseboard */}
            <polygon points="0,352 280,352 280,460 0,460" fill="url(#jaraStudioFloor)" />
            <line x1="0" y1="352" x2="280" y2="352" stroke="#334155" strokeWidth="1.5" />
            <ellipse cx="140" cy="406" rx="56" ry="12" fill="#020617" opacity="0.55" />

            {/* Ambient Stage Glow */}
            <circle cx="140" cy="128" r="118" fill="url(#jaraStageGlow)" />

            {/* Speaking / thinking / interrupted ring around upper presentation aura */}
            {!staticMode && (mood === "speaking" || mood === "thinking" || mood === "interrupted") && (
              <circle
                cx="140"
                cy="92"
                r={46 + clampedLevel * 9}
                fill="none"
                stroke={mood === "thinking" ? "#38bdf8" : mood === "interrupted" ? "#f59e0b" : "#10b981"}
                strokeOpacity="0.38"
                strokeWidth="2"
              />
            )}

            {/* Formal Office Shoes (head-to-toe grounded on office floor) */}
            <path d="M111 396 L128 396 L130 407 C124 410, 112 410, 106 406 Z" fill="#0f172a" stroke="#334155" strokeWidth="1" />
            <path d="M152 396 L169 396 L174 406 C168 410, 156 410, 150 407 Z" fill="#0f172a" stroke="#334155" strokeWidth="1" />

            {/* Tailored Formal Office Trousers */}
            <path
              d="M112 246 L168 246 L166 398 L150 398 L143 292 L137 292 L130 398 L114 398 Z"
              fill="url(#jaraTrousers)"
            />
            {/* Crisp center trouser crease highlights */}
            <line x1="122" y1="266" x2="122" y2="394" stroke="#334155" strokeOpacity="0.35" strokeWidth="1.2" />
            <line x1="158" y1="266" x2="158" y2="394" stroke="#334155" strokeOpacity="0.35" strokeWidth="1.2" />
            {/* Slim formal office belt */}
            <rect x="111" y="241" width="58" height="7" rx="2" fill="#0f172a" />
            <rect x="136" y="242" width="8" height="5" rx="1" fill="#10b981" />

            {/* Left & Right Presenter Arms with live gesture animation when speaking */}
            <g transform={`rotate(${gestureLift * 0.6} 102 156)`}>
              <path
                d="M102 146 C86 164, 82 204, 88 238 L100 236 C97 206, 100 176, 110 156 Z"
                fill="url(#jaraSuitFull)"
              />
              {/* Left hand */}
              <ellipse cx="94" cy="242" rx="6.5" ry="8" fill="#f0c7ad" />
            </g>
            <g transform={`rotate(${-gestureLift * 0.9} 178 156)`}>
              <path
                d="M178 146 C194 164, 198 202, 192 234 L180 232 C183 204, 180 176, 170 156 Z"
                fill="url(#jaraSuitFull)"
              />
              {/* Right hand */}
              <ellipse cx="186" cy="238" rx="6.5" ry="8" fill="#f0c7ad" />
            </g>

            {/* Formal Tailored Office Blazer & Collared Blouse */}
            <path
              d="M100 144 C108 134, 122 132, 140 132 C158 132, 172 134, 180 144 L173 246 L107 246 Z"
              fill="url(#jaraSuitFull)"
            />
            {/* Crisp white collared office blouse */}
            <path d="M124 132 L140 186 L156 132 Z" fill="#f8fafc" />
            {/* Blazer lapels */}
            <path d="M119 133 L135 186 L126 192 L111 144 Z" fill="#152b47" />
            <path d="M161 133 L145 186 L154 192 L169 144 Z" fill="#152b47" />
            {/* Blazer buttons & emerald lapel pin */}
            <circle cx="140" cy="204" r="2.6" fill="#0f172a" />
            <circle cx="140" cy="222" r="2.6" fill="#0f172a" />
            <circle cx="158" cy="164" r="3" fill="#10b981" />

            {/* Neck */}
            <rect x="131" y="114" width="18" height="22" rx="8" fill="#e6b89c" />

            {/* Head group with gentle tilt & breathing cadence */}
            <g transform={`translate(0 ${torsoBreathY.toFixed(2)}) rotate(${headTilt.toFixed(2)} 140 84)`}>
              {/* Professional styled hair */}
              <path
                d="M104 84 C103 48, 119 36, 140 36 C161 36, 177 48, 176 84 C176 108, 170 120, 163 123 L117 123 C110 120, 104 108, 104 84 Z"
                fill="#1f2937"
              />
              {/* Face */}
              <ellipse cx="140" cy="84" rx="28" ry="34" fill="#f0c7ad" />
              {/* Side hair framing */}
              <path
                d="M112 78 C114 54, 127 44, 141 44 C156 44, 167 55, 168 78 C162 63, 153 55, 140 55 C125 55, 118 63, 112 78 Z"
                fill="#1f2937"
              />
              {/* Eyebrows */}
              <path d="M122 73 Q128 70 134 72" stroke="#1f2937" strokeWidth="2" fill="none" strokeLinecap="round" />
              <path d="M146 72 Q152 70 158 73" stroke="#1f2937" strokeWidth="2" fill="none" strokeLinecap="round" />

              {/* Eyes with natural blink */}
              {blinking ? (
                <>
                  <line x1="124" y1="81" x2="133" y2="81" stroke="#1f2937" strokeWidth="2" strokeLinecap="round" />
                  <line x1="147" y1="81" x2="156" y2="81" stroke="#1f2937" strokeWidth="2" strokeLinecap="round" />
                </>
              ) : (
                <>
                  <circle cx="128.5" cy="81" r="3.2" fill="#1e293b" />
                  <circle cx="151.5" cy="81" r="3.2" fill="#1e293b" />
                  <circle cx="129.6" cy="79.8" r="1.1" fill="#ffffff" />
                  <circle cx="152.6" cy="79.8" r="1.1" fill="#ffffff" />
                </>
              )}

              {/* Subtle nose */}
              <path d="M140 84 L138.5 92 Q140 93.5 141.5 92" stroke="#c89578" strokeWidth="1.4" fill="none" strokeLinecap="round" />

              {/* Voice-synced mouth */}
              {mouthOpen <= 2.6 ? (
                <path
                  d="M131 101 Q140 107 149 101"
                  stroke="#9f4f4b"
                  strokeWidth="2.2"
                  fill="none"
                  strokeLinecap="round"
                />
              ) : (
                <ellipse
                  cx="140"
                  cy="102"
                  rx={8.5}
                  ry={Math.min(7, mouthOpen / 2)}
                  fill="#7f1d1d"
                  stroke="#9f4f4b"
                  strokeWidth="1.5"
                />
              )}
            </g>
          </svg>
        ) : (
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
            <rect x="18" y="18" width="60" height="84" rx="4" fill="#334155" opacity="0.22" />
            <rect x="162" y="18" width="60" height="84" rx="4" fill="#334155" opacity="0.18" />
            <circle cx="120" cy="96" r="96" fill="url(#jaraGlow)" />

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

            <path
              d="M44 240 C48 182, 76 164, 120 164 C164 164, 192 182, 196 240 Z"
              fill="url(#jaraBlazer)"
            />
            <path d="M98 164 L120 206 L142 164 Z" fill="#f8fafc" />
            <path d="M92 164 L112 206 L102 214 L82 174 Z" fill="#172e4d" />
            <path d="M148 164 L128 206 L138 214 L158 174 Z" fill="#172e4d" />
            <circle cx="146" cy="194" r="3.5" fill="#10b981" />

            <rect x="108" y="138" width="24" height="30" rx="10" fill="#e6b89c" />

            <g transform={`rotate(${headTilt} 120 96)`}>
              <path
                d="M72 96 C70 50, 92 34, 120 34 C148 34, 170 50, 168 96 C168 124, 162 142, 152 146 L88 146 C78 142, 72 124, 72 96 Z"
                fill="#1f2937"
              />
              <ellipse cx="120" cy="96" rx="38" ry="45" fill="#f0c7ad" />
              <path
                d="M82 88 C84 56, 102 44, 122 44 C142 44, 156 58, 158 88 C150 68, 138 58, 120 58 C100 58, 90 68, 82 88 Z"
                fill="#1f2937"
              />
              <path d="M96 81 Q104 77 112 80" stroke="#1f2937" strokeWidth="2.4" fill="none" strokeLinecap="round" />
              <path d="M128 80 Q136 77 144 81" stroke="#1f2937" strokeWidth="2.4" fill="none" strokeLinecap="round" />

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

              <path d="M120 96 L118 106 Q120 108 122 106" stroke="#c89578" strokeWidth="1.6" fill="none" strokeLinecap="round" />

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
        )}

        {/* Bottom subtle state pill */}
        <div className="absolute bottom-2 inset-x-2 flex items-center justify-between rounded-lg bg-black/55 backdrop-blur px-2.5 py-1 text-[11px] text-slate-200">
          <span aria-live="polite">{statusLabel}</span>
          {staticMode && <span className="text-[10px] text-amber-300">Low-resource</span>}
        </div>
      </div>
    </div>
  )
}
