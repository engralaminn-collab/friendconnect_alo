import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { featureGateFailure } from '@/lib/jara-route-guards'
import { db } from '@/lib/db'
import { typedDb } from '@/lib/db-typed'
import { aiChat, aiVisionChat, AIInputRejectedError, getVisionCapability, isAIConfigured, validateVisionImageDataUrl } from '@/lib/ai'
import { buildJaraConversationContext } from '@/lib/ai-input'
import { assertJaraEnabled } from '@/lib/jara-admin'
import { rateLimit } from '@/lib/cache'
import { buildJaraSystemPrompt } from '@/lib/jara-prompt'
import { getActiveDirective } from '@/lib/jara-directive'
import { JARA_ID, JARA_DEFAULT_CONFIG } from '@/lib/jara'
import { getVoiceCapability, synthesizeSpeechServer, transcribeAudioServer } from '@/lib/jara-voice'

export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)
  try {
    await assertJaraEnabled('voice')
  } catch (e) {
    return featureGateFailure(e)
  }

  const limited = await rateLimit(`jara-voice:${me.id}`, 10, 60).catch(() => null)
  if (limited === null) return errorJson('Voice request protection is temporarily unavailable', 503)
  if (!limited.allowed) return errorJson('Rate limit exceeded', 429)

  const cap = getVoiceCapability()
  let transcript = ''
  let imageDataUrl: string | null = null
  let callMode: 'audio' | 'video' = 'audio'
  let presentationMode = false
  const contentType = (req.headers.get('content-type') || '').toLowerCase()

  if (contentType.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null)
    if (!form) return errorJson('Invalid multipart form', 400)
    const audio = form.get('audio')
    if (audio instanceof File) {
      if (!audio.type.startsWith('audio/')) return errorJson('Audio file required', 400)
      if (audio.size > 25 * 1024 * 1024) return errorJson('Audio file too large (max 25MB)', 413)
      const buf = Buffer.from(await audio.arrayBuffer())
      const lang = typeof form.get('language') === 'string' ? String(form.get('language')) : undefined
      const asr = await transcribeAudioServer(buf, audio.name || 'voice.webm', audio.type, lang)
      if (!asr.ok) return errorJson(asr.error || 'Server ASR unavailable', asr.httpStatus || 503)
      transcript = asr.text || ''
    } else {
      const t = form.get('transcript') || form.get('text')
      if (typeof t === 'string') transcript = t
    }
    const imgField = form.get('imageDataUrl')
    if (typeof imgField === 'string' && imgField.trim()) imageDataUrl = imgField.trim()
    if (form.get('callMode') === 'video') callMode = 'video'
    if (form.get('presentationMode') === 'true') presentationMode = true
  } else {
    let body: any
    try { body = await req.json() } catch { return errorJson('Invalid JSON', 400) }
    transcript = typeof body.transcript === 'string' ? body.transcript : typeof body.text === 'string' ? body.text : ''
    if (typeof body.imageDataUrl === 'string' && body.imageDataUrl.trim()) imageDataUrl = body.imageDataUrl.trim()
    if (body.callMode === 'video') callMode = 'video'
    if (Boolean(body.presentationMode)) presentationMode = true
  }

  if (imageDataUrl) {
    const check = validateVisionImageDataUrl(imageDataUrl)
    if (!check.ok) return errorJson(check.error, 400)
  }

  if (!transcript.trim()) return errorJson('transcript required', 400)
  if (transcript.length > 4000) return errorJson('Transcript is too long', 413)

  if (!isAIConfigured()) return errorJson('Jara language model is not configured', 503)

  const transcriptText = transcript.trim()
  try {
    await typedDb.message.create({
      data: {
        senderId: me.id,
        receiverId: JARA_ID,
        content: transcriptText.slice(0, 5000),
        type: 'text',
        status: 'SENT',
      },
    })
  } catch {
    // Match Jara text chat behavior: still answer if history persistence is unavailable.
  }

  const now = new Date()
  const persistedRows = await db.message.findMany({
    where: {
      AND: [
        { OR: [{ senderId: me.id, receiverId: JARA_ID }, { senderId: JARA_ID, receiverId: me.id }] },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        { OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 24,
    select: { senderId: true, receiverId: true, content: true, deletedFor: true, expiresAt: true, scheduledFor: true },
  }).catch(() => [])
  const context = buildJaraConversationContext(persistedRows, me.id, JARA_ID, transcriptText)

  let jaraConfig: any = null
  try {
    jaraConfig = await typedDb.jaraConfig.findFirst({ where: { isLive: true }, orderBy: { version: 'desc' } })
  } catch {}
  if (!jaraConfig) jaraConfig = { ...JARA_DEFAULT_CONFIG, version: 1 }

  const visionCap = getVisionCapability('private')
  const presentationGuidance = callMode === 'video'
    ? (presentationMode
        ? ' This is a live full-body office presentation video call where the user has placed their camera at presentation distance so they can be seen head-to-toe in formal office attire. Speak naturally and respectfully like a professional colleague/coach.'
        : ' This is a live video call with Jara.')
    : ''
  const activeDirective = await getActiveDirective()
  const basePrompt = `${buildJaraSystemPrompt({ ...(jaraConfig || {}), activeDirective }, 'voice')}${presentationGuidance}`
  const visionActivePrompt = `${basePrompt} A live consented camera frame from the user is attached. Directly observe ONLY what is genuinely visible in the frame (appearance, hairstyle, formal office attire, posture, framing, lighting) and give warm, respectful, constructive, conversational feedback in the user's language (Bangla, English, or Banglish). Never invent visual details you cannot clearly see. Treat the speech transcript as potentially imperfect; if an unclear word changes the meaning, ask a short clarification.`
  const noVisionHonestPrompt = `${basePrompt}${imageDataUrl ? ` IMPORTANT HONESTY RULE: The user shared their camera, but live visual analysis is NOT active on this turn (${visionCap.blockedReason || 'vision model unavailable'}). You CANNOT see their camera frame, hairstyle, outfit, or appearance right now. State this clearly and honestly, never guess or pretend to see what they look like, while still helping conversationally.` : ''} Treat the speech transcript as potentially imperfect; if an unclear word changes the meaning, ask a short clarification.`

  try {
    let reply = ''
    let usedVision = false
    if (imageDataUrl && visionCap.configured && visionCap.permitted) {
      try {
        const vr = await aiVisionChat(context, imageDataUrl, visionActivePrompt, { dataClass: 'private' })
        reply = vr.content
        usedVision = vr.usedVision
      } catch (err) {
        if (err instanceof AIInputRejectedError) throw err
        // Vision failed at runtime: switch to the honest no-vision prompt so Jara never pretends to see!
        reply = await aiChat(context, noVisionHonestPrompt, { dataClass: 'private' })
      }
    } else {
      reply = await aiChat(context, noVisionHonestPrompt, { dataClass: 'private' })
    }
    try {
      await typedDb.message.create({
        data: {
          senderId: JARA_ID,
          receiverId: me.id,
          content: String(reply).slice(0, 5000),
          type: 'text',
          status: 'SENT',
        },
      })
    } catch {}

    let audioBase64: string | undefined
    let audioMimeType: string | undefined
    let ttsProvider: string | undefined
    if (cap.tts.configured) {
      const tts = await synthesizeSpeechServer(reply, {
        language: jaraConfig.voiceLanguage,
        voice: jaraConfig.voiceModel,
        speed: Number(jaraConfig.speakingSpeed) || 1.0,
      })
      if (tts.ok && tts.audioBase64) {
        audioBase64 = tts.audioBase64
        audioMimeType = tts.mimeType
        ttsProvider = tts.provider
      }
    }

    return json({
      reply,
      transcript: transcriptText,
      voiceMode: cap.mode,
      callMode,
      usedVision,
      visionConfigured: visionCap.configured,
      visionPermitted: visionCap.permitted,
      visionBlockedReason: visionCap.blockedReason,
      ...(audioBase64 ? { audioBase64, audioMimeType, ttsProvider } : {}),
    })
  } catch (err: any) {
    if (err instanceof AIInputRejectedError) {
      const rejectedReason = String(err.message || 'Input blocked by guardrails').slice(0, 300)
      return errorJson(rejectedReason, 400, 'AI_INPUT_REJECTED')
    }
    return errorJson('Jara language model is temporarily unavailable', 502)
  }
}
