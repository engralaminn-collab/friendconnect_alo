/**
 * POST /api/jara/voice-turn — transcribe ONE human utterance from a live call.
 *
 * Authenticated, membership-gated (same rule as messaging), JARA calls kill
 * switch enforced, rate limited, private data class. This endpoint does NOT
 * generate a reply and does NOT play audio — the client posts the resulting
 * text into the conversation through the ordinary messages pipeline, so the
 * governed JARA responder, mention detection, distributed single-flight lock
 * and socket fan-out are all reused unchanged.
 *
 * Returns { text, language, provider, latencyMs }. When no server ASR is
 * configured, returns 503 { configured: false } — never a fabricated transcript.
 */
import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { rateLimit } from '@/lib/cache'
import { canSendMessage } from '@/lib/authz'
import { db } from '@/lib/db'
import { JARA_ID } from '@/lib/jara'
import { assertJaraEnabled } from '@/lib/jara-admin'
import { handleRouteError } from '@/lib/api-errors'
import { transcribeAudioServer } from '@/lib/jara-voice'
import { normalizeLanguageHint } from '@/lib/jara-voice-turn'

const MAX_AUDIO_BYTES = 10 * 1024 * 1024

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)

    try {
      await assertJaraEnabled('calls')
    } catch (error) {
      const candidate = error as { status?: number; message?: string }
      if (candidate?.status === 403) return errorJson(candidate?.message || 'Jara calls are disabled by a Super Admin.', 403)
      if (candidate?.status === 503) return errorJson('Jara AI is currently disabled by a Super Admin.', 503)
      return handleRouteError(error, 'POST /api/jara/voice-turn (calls gate)')
    }

    const limited = await rateLimit(`jara-voice-turn:${me.id}`, 40, 60).catch(() => null)
    if (limited === null) return errorJson('Jara request protection is temporarily unavailable', 503)
    if (!limited.allowed) return errorJson('Rate limit exceeded', 429)

    const form = await req.formData().catch(() => null)
    if (!form) return errorJson('multipart/form-data with an `audio` file is required', 400)

    const conversationId = typeof form.get('conversationId') === 'string' ? String(form.get('conversationId')).slice(0, 191) : ''
    if (!conversationId) return errorJson('conversationId is required', 400)
    const access = await canSendMessage(me.id, { conversationId }).catch(() => ({ allowed: false as const }))
    if (!('allowed' in access) || !access.allowed) return errorJson('Conversation not found or not a member', 403)

    // Match the participant-token gate: Jara must have been invited before
    // conversation audio is sent to an ASR provider. Fail closed on DB errors.
    const jaraMember = await db.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: JARA_ID } },
      select: { conversationId: true },
    }).catch(() => null)
    if (!jaraMember) return errorJson('Jara is not a participant in this conversation', 409)

    const audio = form.get('audio')
    if (!(audio instanceof Blob)) return errorJson('Missing `audio` file', 400)
    if (audio.size === 0) return errorJson('Empty audio payload', 400)
    if (audio.size > MAX_AUDIO_BYTES) return errorJson('Audio payload exceeds the 10 MB turn limit', 413)

    const languageHint = typeof form.get('language') === 'string' ? String(form.get('language')) : undefined
    const language = normalizeLanguageHint(languageHint)
    const mimeType = audio.type || 'audio/webm'
    const filename = mimeType.includes('wav') ? 'turn.wav' : mimeType.includes('ogg') ? 'turn.ogg' : 'turn.webm'

    const buffer = Buffer.from(await audio.arrayBuffer())
    const started = Date.now()
    const result = await transcribeAudioServer(buffer, filename, mimeType, language)
    if (!result.ok) {
      const status = result.httpStatus && result.httpStatus >= 500 ? 503 : 502
      return json({ configured: false, error: result.error || 'ASR unavailable', provider: result.provider ?? null }, status)
    }
    return json({ text: result.text, language: language ?? null, provider: result.provider, latencyMs: Date.now() - started })
  } catch (err) {
    return handleRouteError(err, 'POST /api/jara/voice-turn')
  }
}
