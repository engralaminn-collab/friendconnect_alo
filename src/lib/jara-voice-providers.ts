/**
 * Local-first Speech-to-Text (Whisper-compatible) and Text-to-Speech
 * (Piper-compatible) provider adapters for Jara real-time media sessions.
 *
 * Security & privacy invariants:
 *   - Credentials and endpoints live strictly server-side; never exposed to browsers.
 *   - Private user audio is NEVER sent to an external cloud STT endpoint unless
 *     AI_ALLOW_EXTERNAL_PRIVATE_CONTENT=true is explicitly set.
 *   - Unconfigured providers are reported honestly (`configured: false`) rather
 *     than pretending a real server media service is active.
 */

import { isPrivateEndpoint } from './ai-gateway'

export interface VoiceProviderProbe {
  stt: {
    provider: 'whisper' | 'browser-fallback'
    configured: boolean
    local: boolean
    endpoint: string | null
  }
  tts: {
    provider: 'piper' | 'browser-fallback'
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
  provider: 'piper' | 'browser-fallback'
  local: boolean
  firstAudioMs: number
  configured: boolean
}

function externalPrivateAllowed(): boolean {
  return process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT === 'true'
}

export function probeVoiceProviders(): VoiceProviderProbe {
  const sttUrl = (process.env.WHISPER_STT_URL || '').trim() || null
  const ttsUrl = (process.env.PIPER_TTS_URL || '').trim() || null
  const livekitConfigured = Boolean(
    process.env.LIVEKIT_URL?.trim() &&
      process.env.LIVEKIT_API_KEY?.trim() &&
      process.env.LIVEKIT_API_SECRET?.trim(),
  )
  return {
    stt: {
      provider: sttUrl ? 'whisper' : 'browser-fallback',
      configured: Boolean(sttUrl),
      local: sttUrl ? isPrivateEndpoint(sttUrl) : true,
      endpoint: sttUrl ? redactEndpointHost(sttUrl) : null,
    },
    tts: {
      provider: ttsUrl ? 'piper' : 'browser-fallback',
      configured: Boolean(ttsUrl),
      local: ttsUrl ? isPrivateEndpoint(ttsUrl) : true,
      endpoint: ttsUrl ? redactEndpointHost(ttsUrl) : null,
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
  const endpoint = (process.env.WHISPER_STT_URL || '').trim()
  if (!endpoint) {
    throw new Error('Whisper STT service is not configured (set WHISPER_STT_URL)')
  }
  const dataClass = opts.dataClass ?? 'private'
  const local = isPrivateEndpoint(endpoint)
  if (dataClass === 'private' && !local && !externalPrivateAllowed()) {
    throw new Error(
      'Private audio transcription blocked: WHISPER_STT_URL points to an external host and AI_ALLOW_EXTERNAL_PRIVATE_CONTENT is not enabled',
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
  form.append('model', process.env.WHISPER_MODEL || 'whisper-1')
  if (opts.language) form.append('language', opts.language)

  const headers: Record<string, string> = {}
  if (process.env.WHISPER_API_KEY) {
    headers.Authorization = `Bearer ${process.env.WHISPER_API_KEY}`
  }

  const target = endpoint.endsWith('/transcriptions') || endpoint.endsWith('/inference')
    ? endpoint
    : `${endpoint.replace(/\/$/, '')}/v1/audio/transcriptions`

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000)

  try {
    const res = await fetch(target, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    })
    if (!res.ok) {
      throw new Error(`Whisper STT returned HTTP ${res.status}`)
    }
    const body = (await res.json().catch(() => null)) as { text?: string; language?: string } | null
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    return {
      text,
      provider: 'whisper',
      local,
      latencyMs: Date.now() - startedAt,
      language: body?.language || opts.language,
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
  const endpoint = (process.env.PIPER_TTS_URL || '').trim()
  if (!endpoint) {
    return {
      audio: null,
      mimeType: 'audio/wav',
      provider: 'browser-fallback',
      local: true,
      firstAudioMs: 0,
      configured: false,
    }
  }

  const dataClass = opts.dataClass ?? 'private'
  const local = isPrivateEndpoint(endpoint)
  if (dataClass === 'private' && !local && !externalPrivateAllowed()) {
    throw new Error(
      'Private TTS blocked: PIPER_TTS_URL points to an external host and AI_ALLOW_EXTERNAL_PRIVATE_CONTENT is not enabled',
    )
  }

  const startedAt = Date.now()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (process.env.PIPER_API_KEY) {
    headers.Authorization = `Bearer ${process.env.PIPER_API_KEY}`
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000)

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: text.slice(0, 1200),
        voice: opts.voice || process.env.PIPER_VOICE || 'en_US-lessac-medium',
        language: opts.language || 'en',
      }),
      signal: controller.signal,
    })
    if (!res.ok) {
      throw new Error(`Piper TTS returned HTTP ${res.status}`)
    }
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'audio/wav'
    const buf = Buffer.from(await res.arrayBuffer())
    return {
      audio: buf,
      mimeType,
      provider: 'piper',
      local,
      firstAudioMs: Date.now() - startedAt,
      configured: true,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
