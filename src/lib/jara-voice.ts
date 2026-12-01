/**
 * Compatibility facade over `./jara-voice-providers.ts` (the canonical voice
 * engine). Kept for the health/status routes (`getVoiceCapability`) and the
 * legacy call sites that expect a non-throwing `{ ok, ... }` result contract.
 * New code should import from `jara-voice-providers` directly.
 *
 * Every privacy invariant (external-endpoint gating, private audio rules) is
 * enforced in the canonical module — this file adds no behaviour of its own.
 */

import {
  probeVoiceProviders,
  resolveSttEndpoint,
  resolveTtsEndpoint,
  synthesizeSpeech,
  transcribeAudio,
} from './jara-voice-providers'

export type VoiceProviderMode = 'browser_fallback' | 'server_asr_tts' | 'unconfigured'

export function getVoiceCapability() {
  const probe = probeVoiceProviders()
  const stt = resolveSttEndpoint()
  const tts = resolveTtsEndpoint()
  const hasServerAsr = probe.stt.configured
  const hasServerTts = probe.tts.configured

  return {
    mode: (hasServerAsr || hasServerTts ? 'server_asr_tts' : 'browser_fallback') as VoiceProviderMode,
    stt: {
      provider: stt.url
        ? stt.protocol === 'openai'
          ? 'openai_whisper'
          : 'whisper_server'
        : 'browser_web_speech_fallback',
      configured: hasServerAsr,
      bengali: hasServerAsr ? 'supported_via_whisper' : 'browser_dependent',
    },
    tts: {
      provider: tts.url
        ? tts.protocol === 'piper'
          ? 'piper_server'
          : tts.protocol === 'openai'
            ? 'openai_tts'
            : 'tts_server'
        : 'browser_speech_synthesis_fallback',
      configured: hasServerTts,
      bengali: hasServerTts ? 'requires_model_check' : 'browser_dependent',
    },
    realtime: {
      // Streaming ASR/TTS is not yet wired through these adapters; honest false.
      streamingAsr: false,
      streamingTts: false,
      bargeIn: false,
    },
    note:
      hasServerAsr || hasServerTts
        ? 'Server-side speech endpoint configured for voice requests.'
        : 'Server-side Bangla ASR/TTS not configured in this environment. Browser Web Speech API fallback is preview-only.',
  }
}

export interface TranscribeResult {
  ok: boolean
  text?: string
  provider?: string
  error?: string
  httpStatus?: number
}

export async function transcribeAudioServer(
  buffer: Buffer,
  filename: string,
  mimeType: string,
  language?: string,
): Promise<TranscribeResult> {
  try {
    const res = await transcribeAudio(new Uint8Array(buffer), {
      mimeType,
      filename,
      language,
      dataClass: 'private',
      timeoutMs: 30_000,
    })
    if (!res.text) {
      return { ok: false, error: 'ASR returned empty transcript', httpStatus: 502 }
    }
    return { ok: true, text: res.text, provider: resolveSttEndpoint().protocol === 'openai' ? 'openai_whisper' : 'whisper_server' }
  } catch (e: any) {
    const msg: string = e?.message || 'ASR request failed'
    const httpStatus = /not configured/i.test(msg) ? 503 : 502
    return { ok: false, error: msg, httpStatus }
  }
}

export interface SynthesizeResult {
  ok: boolean
  audioBase64?: string
  mimeType?: string
  provider?: string
  error?: string
  httpStatus?: number
}

export async function synthesizeSpeechServer(
  text: string,
  opts: { language?: string; voice?: string; speed?: number } = {},
): Promise<SynthesizeResult> {
  try {
    const res = await synthesizeSpeech(text, {
      voice: opts.voice,
      language: opts.language,
      dataClass: 'private',
      timeoutMs: 25_000,
    })
    if (!res.configured || !res.audio) {
      return { ok: false, error: 'No server TTS configured', httpStatus: 503 }
    }
    return {
      ok: true,
      audioBase64: res.audio.toString('base64'),
      mimeType: res.mimeType,
      provider: res.provider === 'piper' ? 'piper_server' : 'tts_server',
    }
  } catch (e: any) {
    const msg: string = e?.message || 'TTS request failed'
    const httpStatus = /not configured|No server TTS/i.test(msg) ? 503 : 502
    return { ok: false, error: msg, httpStatus }
  }
}
