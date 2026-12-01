/**
 * Jara lip-sync envelope — pure functions, no DOM/three.js dependencies.
 *
 * Maps (time, smoothedSpeechLevel) -> ARKit-style blendshape weights for the
 * human face renderer (src/components/jara/JaraHumanAvatar.tsx). Deterministic
 * so it can be unit-tested; the renderer feeds an AnalyserNode-derived or
 * simulated 0..1 envelope as `level`.
 *
 * The output is an *approximation* of speech articulation driven by amplitude,
 * not a phoneme recognizer. When level ~ 0 the face relaxes to a soft smile.
 */

export interface VisemeWeights {
  jawOpen: number
  mouthPucker: number
  mouthFunnel: number
  mouthStretchL: number
  mouthStretchR: number
  mouthClose: number
  mouthSmileL: number
  mouthSmileR: number
  mouthFrownL: number
  mouthFrownR: number
  mouthPressL: number
  mouthPressR: number
  mouthUpperUpL: number
  mouthUpperUpR: number
  mouthLowerDownL: number
  mouthLowerDownR: number
}

export const VISEME_KEYS = [
  'jawOpen', 'mouthPucker', 'mouthFunnel', 'mouthStretchL', 'mouthStretchR',
  'mouthClose', 'mouthSmileL', 'mouthSmileR', 'mouthFrownL', 'mouthFrownR',
  'mouthPressL', 'mouthPressR', 'mouthUpperUpL', 'mouthUpperUpR',
  'mouthLowerDownL', 'mouthLowerDownR',
] as const

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** Smooth (attack/decay) an envelope level toward its target. */
export function smoothLevel(previous: number, target: number, attack = 0.45, decay = 0.18): number {
  const p = clamp01(previous)
  const t = clamp01(target)
  const rate = t >= p ? attack : decay
  return p + (t - p) * rate
}

/**
 * Compute blendshape weights at time `tSeconds` for a smoothed speech level (0..1).
 * Deterministic in (tSeconds, level).
 */
export function computeVisemes(tSeconds: number, level: number): VisemeWeights {
  const s = clamp01(level)
  const t = Number.isFinite(tSeconds) ? tSeconds : 0

  // Pseudo-phoneme oscillators. Slow axis chooses round vs. spread shapes,
  // fast axes modulate aperture so the mouth never looks static mid-syllable.
  const slow = Math.sin(t * 4.7 + 0.6)
  const fast = Math.sin(t * 13.1) * Math.sin(t * 7.3 + 1.9)
  const aperture = clamp01(0.55 + 0.45 * fast)

  const jawOpen = clamp01(s * (0.35 + 0.65 * aperture))
  const round = clamp01(Math.max(0, slow)) * s
  const wide = clamp01(Math.max(0, -slow)) * s

  // Consonant closures: narrow pulses when the fast oscillator is deep.
  const closureRaw = clamp01((Math.sin(t * 9.3 + 0.4) * Math.sin(t * 3.7 + 2.1) - 0.55) / 0.45)
  const mouthClose = clamp01(closureRaw * s * 0.9)

  const baselineSmile = 0.1 + 0.06 * Math.sin(t * 0.9 + 1.2)
  const smile = clamp01(baselineSmile + s * 0.18)

  return {
    jawOpen: clamp01(jawOpen * (1 - mouthClose * 0.85)),
    mouthPucker: clamp01(round * 0.72 * (1 - mouthClose)),
    mouthFunnel: clamp01(round * 0.4 * (1 - mouthClose)),
    mouthStretchL: clamp01(wide * 0.55 * (1 - mouthClose)),
    mouthStretchR: clamp01(wide * 0.55 * (1 - mouthClose)),
    mouthClose,
    mouthSmileL: smile,
    mouthSmileR: smile,
    mouthFrownL: 0,
    mouthFrownR: 0,
    mouthPressL: clamp01(mouthClose * 0.5),
    mouthPressR: clamp01(mouthClose * 0.5),
    mouthUpperUpL: clamp01(s * aperture * 0.35),
    mouthUpperUpR: clamp01(s * aperture * 0.35),
    mouthLowerDownL: clamp01(s * aperture * 0.4),
    mouthLowerDownR: clamp01(s * aperture * 0.4),
  }
}

/** Blink envelope: 0 → 1 → 0 over roughly 220ms of a blink, else 0. */
export function blinkAmount(elapsedMs: number, blinkDurationMs = 220): number {
  if (!Number.isFinite(elapsedMs)) return 0
  if (elapsedMs < 0 || elapsedMs >= blinkDurationMs) return 0
  const phase = elapsedMs / blinkDurationMs
  return Math.sin(Math.PI * phase)
}

/** Next blink delay in ms, using a caller-supplied RNG (default Math.random). */
export function nextBlinkDelayMs(random: () => number = Math.random): number {
  const r = Number.isFinite(random()) ? random() : 0.5
  const clamped = r < 0 ? 0 : r >= 1 ? 0.999999 : r
  return 2400 + clamped * 3800 // 2.4s – 6.2s, human-like cadence
}

/** Map computed visemes to the facecap.glb blendshape dictionary keys. */
export const VISME_TO_MORPH_NAME: Record<keyof VisemeWeights, string> = {
  jawOpen: 'jawOpen',
  mouthPucker: 'mouthPucker',
  mouthFunnel: 'mouthFunnel',
  mouthStretchL: 'mouthStretch_L',
  mouthStretchR: 'mouthStretch_R',
  mouthClose: 'mouthClose',
  mouthSmileL: 'mouthSmile_L',
  mouthSmileR: 'mouthSmile_R',
  mouthFrownL: 'mouthFrown_L',
  mouthFrownR: 'mouthFrown_R',
  mouthPressL: 'mouthPress_L',
  mouthPressR: 'mouthPress_R',
  mouthUpperUpL: 'mouthUpperUp_L',
  mouthUpperUpR: 'mouthUpperUp_R',
  mouthLowerDownL: 'mouthLowerDown_L',
  mouthLowerDownR: 'mouthLowerDown_R',
}
