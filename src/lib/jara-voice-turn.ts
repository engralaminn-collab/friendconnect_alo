/**
 * Turn controller — client-agnostic orchestration logic for a live JARA turn:
 * segmentation of human speech via the VAD, barge-in arbitration against JARA's
 * own playback, duplicate-utterance suppression, language normalization and
 * sentence chunking for incremental TTS.
 *
 * All functions are pure/deterministic (time is passed in) and unit-tested.
 */

import { DEFAULT_VAD_CONFIG, createVadState, updateVad, type VadConfig, type VadState } from './jara-vad'

export interface TurnOptions {
  vad?: Partial<VadConfig>
  /** Frames of human speech required before a barge-in interrupts JARA. */
  bargeInOnsetFrames: number
  /** Ignore transcripts shorter than this (likely noise/ASR hallucination). */
  minTranscriptChars: number
  /** Ignore a transcript identical to the previous one within this window. */
  duplicateTranscriptWindowMs: number
}

export const DEFAULT_TURN_OPTIONS: TurnOptions = {
  bargeInOnsetFrames: 4,
  minTranscriptChars: 2,
  duplicateTranscriptWindowMs: 4_000,
}

export type TurnEvent =
  | { type: 'utterance_start' }
  | { type: 'utterance_end'; utteranceMs: number; forced: boolean }
  | { type: 'barge_in' }

export interface TurnController {
  vad: VadState
  options: TurnOptions
  config: VadConfig
  jaraSpeaking: boolean
  bargeInFrames: number
  lastTranscript: string
  lastTranscriptAt: number
}

export function createTurnController(options: Partial<TurnOptions> = {}): TurnController {
  const opts: TurnOptions = { ...DEFAULT_TURN_OPTIONS, ...options }
  return {
    vad: createVadState(),
    options: opts,
    config: { ...DEFAULT_VAD_CONFIG, ...(opts.vad || {}) },
    jaraSpeaking: false,
    bargeInFrames: 0,
    lastTranscript: '',
    lastTranscriptAt: 0,
  }
}

export function setJaraSpeaking(controller: TurnController, speaking: boolean): void {
  controller.jaraSpeaking = speaking
  if (!speaking) controller.bargeInFrames = 0
}

/** Feed one analysis frame. Returns zero or more events. */
export function pushFrame(
  controller: TurnController,
  rms: number,
  frameMs: number,
): TurnEvent[] {
  const events: TurnEvent[] = []
  const cfg = controller.config
  const isSpeech = rms >= cfg.speechRmsThreshold

  // Barge-in arbitration while JARA is speaking: human speech wins the floor.
  if (controller.jaraSpeaking && isSpeech) {
    controller.bargeInFrames += 1
    if (controller.bargeInFrames === controller.options.bargeInOnsetFrames) {
      events.push({ type: 'barge_in' })
    }
  } else if (!isSpeech || !controller.jaraSpeaking) {
    controller.bargeInFrames = controller.jaraSpeaking && isSpeech ? controller.bargeInFrames : 0
  }

  const ev = updateVad(controller.vad, rms, frameMs, cfg)
  if (ev) {
    if (ev.type === 'speech_start') events.push({ type: 'utterance_start' })
    else events.push({ type: 'utterance_end', utteranceMs: ev.utteranceMs, forced: ev.forced })
  }
  return events
}

/** Duplicate/hallucination suppression for finalized transcripts. */
export function shouldRejectTranscript(
  controller: TurnController,
  transcript: string,
  nowMs: number,
): { reject: boolean; reason: string | null } {
  const t = String(transcript || '').trim()
  if (t.length < controller.options.minTranscriptChars) {
    return { reject: true, reason: 'transcript_too_short' }
  }
  const normalized = t.toLowerCase().replace(/\s+/g, ' ')
  const previous = controller.lastTranscript.toLowerCase().replace(/\s+/g, ' ')
  if (
    previous &&
    normalized === previous &&
    nowMs - controller.lastTranscriptAt < controller.options.duplicateTranscriptWindowMs
  ) {
    return { reject: true, reason: 'duplicate_transcript' }
  }
  return { reject: false, reason: null }
}

export function noteAcceptedTranscript(controller: TurnController, transcript: string, nowMs: number): void {
  controller.lastTranscript = String(transcript || '').trim()
  controller.lastTranscriptAt = nowMs
}

/** Normalize arbitrary language hints (bn-BD, bangla, en_US, …) to 'bn' | 'en' | undefined. */
export function normalizeLanguageHint(hint?: string | null): 'bn' | 'en' | undefined {
  if (!hint) return undefined
  const h = String(hint).trim().toLowerCase().replace(/_/g, '-')
  if (h === 'bn' || h.startsWith('bn-') || h.includes('bangla') || h.includes('bengali')) return 'bn'
  if (h === 'en' || h.startsWith('en-') || h.includes('english')) return 'en'
  return undefined
}

const SENTENCE_SPLIT_RE = /([.!?।\n;]+["')\]]*\s*)/g
const SENTENCE_END_RE = /[.!?।;]/

/**
 * Split a reply into sentence-sized chunks for incremental TTS synthesis.
 * Preserves Bangla danda (।) and common ASCII terminators. Chunks are capped
 * at `maxLen` characters by falling back to word boundaries.
 */
export function splitSentencesForSpeech(text: string, maxLen = 240): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const parts: string[] = []
  let buffer = ''
  for (const piece of clean.split(SENTENCE_SPLIT_RE)) {
    if (!piece) continue
    buffer += piece
    if (SENTENCE_END_RE.test(piece)) {
      if (buffer.trim()) parts.push(buffer.trim())
      buffer = ''
    }
  }
  if (buffer.trim()) parts.push(buffer.trim())

  const out: string[] = []
  for (const part of parts) {
    if (part.length <= maxLen) {
      out.push(part)
      continue
    }
    let rest = part
    while (rest.length > maxLen) {
      let cut = rest.lastIndexOf(' ', maxLen)
      if (cut < maxLen * 0.5) cut = maxLen // no good word boundary — hard cut
      out.push(rest.slice(0, cut).trim())
      rest = rest.slice(cut).trim()
    }
    if (rest) out.push(rest)
  }
  return out.filter(Boolean)
}
