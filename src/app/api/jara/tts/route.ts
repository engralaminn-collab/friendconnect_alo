/**
 * POST /api/jara/tts — synthesize one Jara utterance as audio.
 *
 * Exists so call participants (e.g. the group-call JARA stage) can play Jara's
 * replies through the shared audio bus and publish them to the room. Governed
 * identically to every other Jara surface: authentication, Super-Admin kill
 * switch (`calls`), rate limit, and a private data class for the content.
 *
 * Honesty contract: when no server TTS is configured this returns 503 with
 * `{ configured: false }` and the client MUST NOT pretend audio was produced —
 * it falls back to showing the reply as text (and optionally local-only browser
 * speech, which is not and cannot be captured into the room track).
 */
import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { rateLimit } from '@/lib/cache'
import { assertJaraEnabled } from '@/lib/jara-admin'
import { handleRouteError } from '@/lib/api-errors'
import { synthesizeSpeechServer } from '@/lib/jara-voice'

const MAX_TEXT = 1200

export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)

  try {
    await assertJaraEnabled('calls')
  } catch (error) {
    const candidate = error as { status?: number; code?: string; message?: string }
    if (candidate?.status === 403) return errorJson(candidate.message || 'Jara calls are disabled by a Super Admin.', 403)
    if (candidate?.status === 503) return errorJson('Jara AI is currently disabled by a Super Admin.', 503)
    return handleRouteError(error, 'POST /api/jara/tts')
  }

  const limited = await rateLimit(`jara-tts:${me.id}`, 30, 60).catch(() => null)
  if (limited === null) return errorJson('Jara request protection is temporarily unavailable', 503)
  if (!limited.allowed) return errorJson('Rate limit exceeded', 429)

  let body: { text?: unknown; language?: unknown; voice?: unknown }
  try {
    body = await req.json()
  } catch {
    return errorJson('Invalid JSON', 400)
  }
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (!text) return errorJson('text required', 400)
  if (text.length > MAX_TEXT) return errorJson(`text too long (max ${MAX_TEXT} characters)`, 413)
  const language = typeof body?.language === 'string' ? body.language.slice(0, 16) : undefined
  const voice = typeof body?.voice === 'string' ? body.voice.slice(0, 64) : undefined

  const tts = await synthesizeSpeechServer(text, { language, voice })
  if (!tts.ok || !tts.audioBase64) {
    return json({ configured: false, provider: null, error: tts.error ?? 'No server TTS configured' }, 503)
  }
  return json({ configured: true, audioBase64: tts.audioBase64, mimeType: tts.mimeType, provider: tts.provider })
}
