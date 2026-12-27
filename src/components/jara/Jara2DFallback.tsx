"use client"

import type { JaraHumanMood } from "./JaraHumanAvatar"

/** Original procedural SVG; no third-party human likeness or model asset. */
export function Jara2DFallback({
  mood,
  speakingLevel = 0,
  reducedMotion = false,
  size,
  className = "",
}: {
  mood: JaraHumanMood
  speakingLevel?: number
  reducedMotion?: boolean
  size: { w: number; h: number }
  className?: string
}) {
  const speaking = mood === "speaking"
  const mouthHeight = speaking && !reducedMotion ? 3 + Math.min(1, Math.max(0, speakingLevel)) * 11 : 3
  return (
    <div
      className={`relative flex flex-col items-center justify-center overflow-hidden rounded-2xl border border-emerald-400/30 bg-gradient-to-b from-slate-700 to-slate-950 ${className}`}
      style={{ width: size.w, height: size.h }}
      role="img"
      data-renderer-status="fallback"
      aria-label={`Jara AI animated 2D fallback, ${mood}; not a real person or transmitted video`}
    >
      <svg viewBox="0 0 160 160" width="70%" height="70%" aria-hidden="true" focusable="false">
        <path d="M24 155 Q29 120 59 116 L101 116 Q131 120 136 155Z" fill="#287a73" />
        <path d="M52 118 L80 145 L108 118" fill="#194f57" />
        <ellipse cx="80" cy="74" rx="47" ry="57" fill="#a65b41" />
        <path d="M33 69 Q26 12 79 11 Q135 8 127 72 Q116 41 99 35 Q66 54 34 55Z" fill="#1a202c" />
        <path d="M48 69 Q59 64 69 69 M92 69 Q103 64 113 69" fill="none" stroke="#352728" strokeWidth="3" strokeLinecap="round" />
        <ellipse cx="59" cy="74" rx="3" ry="4" fill="#201d21" />
        <ellipse cx="102" cy="74" rx="3" ry="4" fill="#201d21" />
        <path d="M80 77 L76 94 Q80 98 85 94" fill="none" stroke="#754431" strokeWidth="2" />
        <ellipse cx="80" cy="109" rx="12" ry={mouthHeight / 2} fill="#4d2430" />
      </svg>
      <span className="absolute top-2 rounded-full bg-slate-950/80 px-2 py-1 text-[10px] font-semibold text-emerald-200">Jara · AI Assistant</span>
      <span className="absolute bottom-2 px-2 text-center text-[10px] text-slate-200">Animated 2D fallback · {mood}</span>
    </div>
  )
}
