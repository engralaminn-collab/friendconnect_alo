/**
 * Canonical Speech-to-Text (Whisper-compatible) and Text-to-Speech (Piper /
 * OpenAI-compatible) provider adapters for Jara real-time media sessions.
 *
 * `jara-voice.ts` is a thin compatibility facade over this module kept for the
 * health/status routes and older call sites — all endpoint resolution, privacy
 * gating and HTTP behaviour live HERE. New code should import from this file.
 *
 * Security & privacy invariants:
 *   - Credentials and endpoints live strictly server-side; never exposed to browsers.
 *   - Private user audio is NEVER sent to an external endpoint unless either
 *     (a) AI_ALLOW_EXTERNAL_PRIVATE_CONTENT=true is explicitly set, or
 *     (b) JARA_VOICE_USE_OPENAI=true AND OPENAI_API_KEY are set AND no custom
 *         endpoint is configured (i.e. the user explicitly opted into the
 *         managed OpenAI audio API). A custom external endpoint always
 *         requires (a).
 *   - Unconfigured providers are reported honestly (`configured: false`) rather
 *     than pretending a real server media service is active.
 *
 * Endpoint resolution (first match wins):
 *   STT: WHISPER_STT_URL > JARA_ASR_URL > WHISPER_URL > FASTER_WHISPER_URL
 *        > (OpenAI audio fallback, see invariant b)
 *   STT key: WHISPER_API_KEY > JARA_ASR_API_KEY
 *   TTS: PIPER_TTS_URL > PIPER_URL  (raw Piper HTTP protocol)
 *        > JARA_TTS_URL > ORPHEUS_URL  (OpenAI-compatible `/v1/audio/speech`)
 *        > (OpenAI audio fallback, see invariant b)
 *   TTS key: PIPER_API_KEY > JARA_TTS_API_KEY
 */

import { isPrivateEndpoint } from './ai-gateway'

export interface VoiceProviderProbe {
  stt: {
    provider: 'whisper' | 'openai-compatible' | 'browser-fallback'
    configured: boolean
    local: boolean
    endpoint: string | null
  }
  tts: {
    provider: 'piper' | 'openai-compatible' | 'browser-fallback' | 'mynah-realtime'
    configured: boolean
    local: boolean
    endpoint: string | null
  }
  livekit: {
    configured: boolean
  }
}

export interface SttResult {
  text: string
  provider: 'whisper'
  local: boolean
  latencyMs: number
  language?: string
}

export interface TtsResult {
  audio: Buffer | null
  mimeType: string
  provider: 'piper' | 'openai-compatible' | 'browser-fallback' | 'mynah-realtime'
  local: boolean
  firstAudioMs: number
  configured: boolean
}

function externalPrivateAllowed(): boolean {
  return process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT === 'true'
}

function openAiAudioEnabled(): boolean {
  return process.env.JARA_VOICE_USE_OPENAI === 'true' && Boolean((process.env.OPENAI_API_KEY || '').trim())
}

function firstEnv(names: readonly string[]): string {
  for (const name of names) {
    const v = (process.env[name] || '').trim()
    if (v) return v
  }
  return ''
}

export type SttProtocol = 'whisper' | 'openai'

export interface ResolvedSttEndpoint {
  url: string
  key: string
  /** 'openai' only for the managed OpenAI audio fallback (no custom endpoint set). */
  protocol: 'whisper' | 'openai'
  local: boolean
}

export interface ResolvedTtsEndpoint {
  url: string
  key: string
  protocol: 'piper' | 'openai-compatible' | 'openai'
  local: boolean
}

const STT_URL_ALIASES = ['WHISPER_STT_URL', 'JARA_ASR_URL', 'WHISPER_URL', 'FASTER_WHISPER_URL'] as const
const STT_KEY_ALIASES = ['WHISPER_API_KEY', 'JARA_ASR_API_KEY'] as const
const TTS_PIPER_ALIASES = ['PIPER_TTS_URL', 'PIPER_URL'] as const
const TTS_OPENAI_ALIASES = ['JARA_TTS_URL', 'ORPHEUS_URL'] as const
const TTS_KEY_ALIASES = ['PIPER_API_KEY', 'JARA_TTS_API_KEY'] as const

/** Resolve the effective STT endpoint. Never throws. Empty url = unconfigured. */
export function resolveSttEndpoint(): ResolvedSttEndpoint {
  const custom = firstEnv(STT_URL_ALIASES)
  const key = firstEnv(STT_KEY_ALIASES) || (custom ? '' : (process.env.OPENAI_API_KEY || '').trim())
  if (custom) return { url: custom, key, protocol: 'whisper', local: isPrivateEndpoint(custom) }
  if (openAiAudioEnabled()) {
    return { url: 'https://api.openai.com/v1/audio/transcriptions', key: (process.env.OPENAI_API_KEY || '').trim(), protocol: 'openai', local: false }
  }
  return { url: '', key: '', protocol: 'whisper', local: true }
}

/** Resolve the effective TTS endpoint. Never throws. Empty url = unconfigured. */
export function resolveTtsEndpoint(): ResolvedTtsEndpoint {
  const piper = firstEnv(TTS_PIPER_ALIASES)
  const key = firstEnv(TTS_KEY_ALIASES)
  if (piper) return { url: piper, key, protocol: 'piper', local: isPrivateEndpoint(piper) }
  const openaiCompat = firstEnv(TTS_OPENAI_ALIASES)
  if (openaiCompat) return { url: openaiCompat, key, protocol: 'openai-compatible', local: isPrivateEndpoint(openaiCompat) }
  if (openAiAudioEnabled()) {
    return { url: 'https://api.openai.com/v1/audio/speech', key: (process.env.OPENAI_API_KEY || '').trim(), protocol: 'openai', local: false }
  }
  return { url: '', key: '', protocol: 'piper', local: true }
}

export function probeVoiceProviders(): VoiceProviderProbe {
  const stt = resolveSttEndpoint()
  const tts = resolveTtsEndpoint()
  const livekitConfigured = Boolean(
    process.env.LIVEKIT_URL?.trim() &&
      process.env.LIVEKIT_API_KEY?.trim() &&
      process.env.LIVEKIT_API_SECRET?.trim(),
  )
  return {
    stt: {
      provider: stt.url ? (stt.protocol === 'openai' ? 'openai-compatible' : 'whisper') : 'browser-fallback',
      configured: Boolean(stt.url),
      local: stt.url ? stt.local : true,
      endpoint: stt.url ? redactEndpointHost(stt.url) : null,
    },
    tts: {
      provider: tts.url ? (tts.protocol === 'piper' ? 'piper' : 'openai-compatible') : 'browser-fallback',
      configured: Boolean(tts.url),
      local: tts.url ? tts.local : true,
      endpoint: tts.url ? redactEndpointHost(tts.url) : null,
    },
    livekit: { configured: livekitConfigured },
  }
}

function redactEndpointHost(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return `${u.protocol}//${u.host}`
  } catch {
    return 'invalid-url'
  }
}

/**
 * Transcribe audio bytes via a local Whisper-compatible HTTP service
 * (supports OpenAI `/v1/audio/transcriptions` or whisper.cpp `/inference`).
 */
export async function transcribeAudio(
  audioBytes: Uint8Array,
  opts: {
    mimeType?: string
    filename?: string
    language?: string
    dataClass?: 'private' | 'public'
    signal?: AbortSignal
    timeoutMs?: number
  } = {},
): Promise<SttResult> {
  const resolved = resolveSttEndpoint()
  if (!resolved.url) {
    throw new Error('Whisper STT service is not configured (set WHISPER_STT_URL / JARA_ASR_URL)')
  }
  const endpoint = resolved.url
  const dataClass = opts.dataClass ?? 'private'
  const local = resolved.local
  if (dataClass === 'private' && !local && resolved.protocol !== 'openai' && !externalPrivateAllowed()) {
    throw new Error(
      'Private audio transcription blocked: STT endpoint points to an external host and AI_ALLOW_EXTERNAL_PRIVATE_CONTENT is not enabled',
    )
  }
  if (!audioBytes || audioBytes.byteLength === 0) {
    throw new Error('Empty audio payload')
  }
  if (audioBytes.byteLength > 10 * 1024 * 1024) {
    throw new Error('Audio payload exceeds 10 MB turn limit')
  }

  const startedAt = Date.now()
  const mime = opts.mimeType || 'audio/webm'
  const filename = opts.filename || 'turn.webm'
  const form = new FormData()
  const copy = new Uint8Array(audioBytes.byteLength)
  copy.set(audioBytes)
  form.append('file', new Blob([copy], { type: mime }), filename)
  form.append('model', process.env.WHISPER_MODEL || process.env.JARA_ASR_MODEL || 'whisper-1')
  if (opts.language) form.append('language', opts.language)

  const headers: Record<string, string> = {}
  if (resolved.key) {
    headers.Authorization = `Bearer ${resolved.key}`
  }

  const target = endpoint.endsWith('/transcriptions') || endpoint.endsWith('/inference') || endpoint.endsWith('/asr')
    ? endpoint
    : `${endpoint.replace(/\/+$/, '')}/v1/audio/transcriptions`

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  if (opts.signal?.aborted) controller.abort()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000)

  try {
    const res = await fetch(target, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
      // A redirect can leave the privacy-approved endpoint, forwarding speech,
      // text or credentials to another host. Never follow it implicitly.
      redirect: 'error',
    })
    if (!res.ok) {
      throw new Error(`Whisper STT returned HTTP ${res.status}`)
    }
    const contentType = res.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      const body = (await res.json().catch(() => null)) as { text?: string; transcript?: string; language?: string } | null
      const text = String(body?.text || body?.transcript || '').trim()
      return {
        text,
        provider: 'whisper',
        local,
        latencyMs: Date.now() - startedAt,
        language: body?.language || opts.language,
      }
    }
    const text = (await res.text().catch(() => '')).trim()
    return {
      text,
      provider: 'whisper',
      local,
      latencyMs: Date.now() - startedAt,
      language: opts.language,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Synthesize spoken audio via a local Piper-compatible HTTP server.
 * When `PIPER_TTS_URL` is not configured, returns an explicit browser fallback
 * result rather than throwing so voice UX degrades transparently.
 */
export async function synthesizeSpeech(
  text: string,
  opts: {
    voice?: string
    language?: string
    dataClass?: 'private' | 'public'
    signal?: AbortSignal
    timeoutMs?: number
  } = {},
): Promise<TtsResult> {
  const resolved = resolveTtsEndpoint()
  if (!resolved.url) {
    return {
      audio: null,
      mimeType: 'audio/wav',
      provider: 'browser-fallback',
      local: true,
      firstAudioMs: 0,
      configured: false,
    }
  }

  const endpoint = resolved.url
  const dataClass = opts.dataClass ?? 'private'
  const local = resolved.local
  if (dataClass === 'private' && !local && resolved.protocol !== 'openai' && !externalPrivateAllowed()) {
    throw new Error(
      'Private TTS blocked: TTS endpoint points to an external host and AI_ALLOW_EXTERNAL_PRIVATE_CONTENT is not enabled',
    )
  }

  const startedAt = Date.now()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (resolved.key) {
    headers.Authorization = `Bearer ${resolved.key}`
  }

  // Two wire protocols share this adapter:
  //   piper            -> raw Piper HTTP server: POST { text, voice, language }, binary WAV back
  //   openai-compatible -> OpenAI `/v1/audio/speech`: POST { model, voice, input, response_format }
  const isPiper = resolved.protocol === 'piper'
  const target = isPiper
    ? endpoint
    : endpoint.endsWith('/speech')
      ? endpoint
      : `${endpoint.replace(/\/+$/, '')}/v1/audio/speech`
  const body = isPiper
    ? JSON.stringify({
        text: text.slice(0, 1200),
        voice: opts.voice || process.env.PIPER_VOICE || 'en_US-lessac-medium',
        language: opts.language || 'en',
      })
    : JSON.stringify({
        model: process.env.JARA_TTS_MODEL || (resolved.protocol === 'openai' ? 'gpt-4o-mini-tts' : 'piper'),
        voice: opts.voice || process.env.JARA_TTS_VOICE || 'alloy',
        input: text.slice(0, 2000),
        speed: 1.0,
        response_format: 'mp3',
      })

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  if (opts.signal?.aborted) controller.abort()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000)

  try {
    const res = await fetch(target, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      // A redirect can leave the privacy-approved endpoint, forwarding speech,
      // text or credentials to another host. Never follow it implicitly.
      redirect: 'error',
    })
    if (!res.ok) {
      throw new Error(`${isPiper ? 'Piper' : 'TTS'} returned HTTP ${res.status}`)
    }
    const mimeType =
      res.headers.get('content-type')?.split(';')[0]?.trim() || (isPiper ? 'audio/wav' : 'audio/mpeg')
    const buf = Buffer.from(await res.arrayBuffer())
    return {
      audio: buf,
      mimeType,
      provider: isPiper ? 'piper' : 'openai-compatible',
      local,
      firstAudioMs: Date.now() - startedAt,
      configured: true,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
