/**
 * Voice activity detection + end-of-turn state machine for JARA live calls.
 *
 * Pure functions, no DOM/WebAudio dependencies — the caller feeds RMS levels
 * (or raw PCM) computed from an AnalyserNode/AudioWorklet in the browser, or
 * from any other source. Deterministic and unit-testable.
 *
 * Design notes:
 *  - Energy-based gating is honest about its limits: it is a noise-tolerant
 *    gate, not a phoneme/intent model. It distinguishes "someone is likely
 *    talking" from silence/noise, with hangover time so brief pauses inside
 *    an utterance do not split turns.
 *  - End-of-turn fires only after `endOfTurnSilenceMs` of continuous sub-
 *    threshold frames following at least `minSpeechMs` of speech.
 *  - `maxUtteranceMs` forces a turn boundary so a monologue (or a stuck
 *    gate) never blocks forever.
 */

export interface VadConfig {
  /** Normalized RMS threshold (0..1) above which a frame counts as speech. */
  speechRmsThreshold: number
  /** Consecutive speech frames required before declaring speech start. */
  onsetFrames: number
  /** Minimum speech duration before an end-of-turn can fire. */
  minSpeechMs: number
  /** Continuous trailing silence required to end the turn. */
  endOfTurnSilenceMs: number
  /** Hard cap for one utterance; forces an end-of-turn boundary. */
  maxUtteranceMs: number
}

export const DEFAULT_VAD_CONFIG: VadConfig = {
  speechRmsThreshold: 0.012,
  onsetFrames: 3,
  minSpeechMs: 250,
  endOfTurnSilenceMs: 800,
  maxUtteranceMs: 30_000,
}

export interface VadState {
  phase: 'silence' | 'onset' | 'speech'
  onsetFrames: number
  speechMs: number
  trailingSilenceMs: number
  utteranceMs: number
  /** True once a speech_start has been emitted for the current utterance. */
  inUtterance: boolean
}

export type VadEvent =
  | { type: 'speech_start' }
  | { type: 'speech_end'; utteranceMs: number; forced: boolean }

export function createVadState(): VadState {
  return {
    phase: 'silence',
    onsetFrames: 0,
    speechMs: 0,
    trailingSilenceMs: 0,
    utteranceMs: 0,
    inUtterance: false,
  }
}

/** Compute normalized RMS (0..1-ish) from floating PCM samples (-1..1). */
export function frameRms(samples: ArrayLike<number>): number {
  const n = samples.length
  if (!n) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const s = samples[i]
    sum += s * s
  }
  return Math.sqrt(sum / n)
}

/** Convert an AnalyserNode byte time-domain array to normalized RMS. */
export function byteTimeDomainToRms(bytes: Uint8Array): number {
  const n = bytes.length
  if (!n) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const v = (bytes[i] - 128) / 128
    sum += v * v
  }
  return Math.sqrt(sum / n)
}

/**
 * Advance the state machine by one frame.
 * @param frameMs wall duration of the frame (e.g. 30ms per analysis tick)
 */
export function updateVad(
  state: VadState,
  rms: number,
  frameMs: number,
  config: VadConfig = DEFAULT_VAD_CONFIG,
): VadEvent | null {
  const frame = Math.max(1, frameMs)
  const speechFrame = rms >= config.speechRmsThreshold

  if (state.inUtterance) state.utteranceMs += frame

  switch (state.phase) {
    case 'silence': {
      if (speechFrame) {
        state.phase = 'onset'
        state.onsetFrames = 1
        state.speechMs = frame
        state.trailingSilenceMs = 0
      }
      return null
    }
    case 'onset': {
      if (speechFrame) {
        state.onsetFrames += 1
        state.speechMs += frame
        state.trailingSilenceMs = 0
        if (state.onsetFrames >= config.onsetFrames) {
          state.phase = 'speech'
          state.inUtterance = true
          state.utteranceMs = state.speechMs
          return { type: 'speech_start' }
        }
        return null
      }
      // Fell back to silence before onset completed — reset.
      state.phase = 'silence'
      state.onsetFrames = 0
      state.speechMs = 0
      return null
    }
    case 'speech': {
      if (speechFrame) {
        state.speechMs += frame
        state.trailingSilenceMs = 0
      } else {
        state.trailingSilenceMs += frame
      }
      // Forced boundary for monologues / stuck gates.
      if (state.utteranceMs >= config.maxUtteranceMs) {
        const utteranceMs = state.utteranceMs
        const reset = createVadState()
        Object.assign(state, reset)
        return { type: 'speech_end', utteranceMs, forced: true }
      }
      if (state.trailingSilenceMs >= config.endOfTurnSilenceMs && state.speechMs >= config.minSpeechMs) {
        const utteranceMs = state.utteranceMs
        const reset = createVadState()
        Object.assign(state, reset)
        return { type: 'speech_end', utteranceMs, forced: false }
      }
      return null
    }
  }
}

/**
 * Barge-in check: is this frame strong evidence of *human* speech continuing
 * while JARA is speaking, and should playback yield? Sustained frames above
 * threshold required by the caller (see jara-voice-turn controller).
 */
export function isBargeInFrame(rms: number, config: VadConfig = DEFAULT_VAD_CONFIG): boolean {
  return rms >= config.speechRmsThreshold
}
