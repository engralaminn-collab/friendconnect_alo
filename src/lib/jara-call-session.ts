/**
 * Governed real-time audio/video AI call session manager for Jara.
 *
 * Enforces:
 *   - Explicit call invitation & explicit transcription consent (no covert capture).
 *   - Clear AI participant identity via `src/lib/ai-identity.ts` (`isAI: true`).
 *   - Governed AI Gateway completion via `aiChatWithMetadata()`.
 *   - Local-first STT (Whisper) and TTS (Piper) via `src/lib/jara-voice-providers.ts`.
 *   - Turn-taking, user barge-in interruption (`AbortController`), silence timeout,
 *     mute, reconnect, and explicit termination.
 *   - LiveKit room participant token minting when LiveKit SFU env vars are configured.
 *   - Per-turn measured latency telemetry (sttMs, llmMs, firstAudioMs, totalMs).
 */

import crypto from 'node:crypto'
import { AccessToken } from 'livekit-server-sdk'
import {
  authorize as authorizeAI,
  defaultIdentity,
  publicAIIdentity,
  type AIIdentity,
} from './ai-identity'
import {
  aiChatStream,
  aiChatWithMetadata,
  aiVisionChat,
  AIInputRejectedError,
  getVisionCapability,
  validateVisionImageDataUrl,
  type VisionCapability,
} from './ai'
import { probeVoiceProviders, synthesizeSpeech, transcribeAudio } from './jara-voice-providers'
import { shouldSuppressJaraTts } from './jara-mynah'
import { JARA_ID } from './jara'

export type JaraMediaState =
  | 'inviting'
  | 'active'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'interrupted'
  | 'reconnecting'
  | 'ended'

export interface JaraMediaConsent {
  /** User explicitly consented to speech transcription for this session. */
  transcription: boolean
  /** Explicit recording opt-in; defaults to false (never covert). */
  recording: boolean
  /** Retain transcript messages after session ends; defaults to false. */
  retainTranscript: boolean
}

export interface JaraTurnMetrics {
  turnIndex: number
  sttMs: number
  llmMs: number
  firstAudioMs: number
  totalMs: number
  provider: string
  sttProvider: 'whisper' | 'client-transcript'
  ttsProvider: 'piper' | 'openai-compatible' | 'browser-fallback' | 'mynah-realtime'
  interrupted: boolean
}

export type PublicAIIdentityPayload = ReturnType<typeof publicAIIdentity>

export interface JaraMediaSessionSnapshot {
  sessionId: string
  userId: string
  conversationId: string | null
  callType: 'audio' | 'video'
  state: JaraMediaState
  muted: boolean
  consent: JaraMediaConsent
  aiIdentity: PublicAIIdentityPayload
  livekit: {
    configured: boolean
    roomName: string | null
    url: string | null
    userToken: string | null
    jaraParticipantIdentity: string
  }
  providers: ReturnType<typeof probeVoiceProviders>
  vision: VisionCapability
  createdAt: string
  lastActivityAt: string
  silenceTimeoutSec: number
  interruptions: number
  turnCount: number
  metrics: {
    avgSttMs: number
    avgLlmMs: number
    avgFirstAudioMs: number
    avgTotalMs: number
    recentTurns: JaraTurnMetrics[]
  }
}

interface InternalSession {
  sessionId: string
  userId: string
  conversationId: string | null
  callType: 'audio' | 'video'
  state: JaraMediaState
  muted: boolean
  consent: JaraMediaConsent
  identity: AIIdentity
  roomName: string | null
  livekitUrl: string | null
  livekitUserToken: string | null
  createdAt: Date
  lastActivityAt: Date
  silenceTimeoutSec: number
  interruptions: number
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  turns: JaraTurnMetrics[]
  activeAbort: AbortController | null
}

const MAX_SESSIONS = 500
const DEFAULT_SILENCE_TIMEOUT_SEC = 180
const sessions = new Map<string, InternalSession>()

function buildCallIdentity(provider = 'ai-gateway', model = 'configured-default'): AIIdentity {
  return defaultIdentity({
    id: 'jara-ai-system-001',
    displayName: 'Jara',
    mode: 'personal',
    providerId: provider,
    model,
  })
}

function pruneEndedSessions() {
  if (sessions.size <= MAX_SESSIONS) return
  const now = Date.now()
  for (const [id, s] of sessions) {
    if (s.state === 'ended' || now - s.lastActivityAt.getTime() > 3_600_000) {
      sessions.delete(id)
    }
    if (sessions.size <= MAX_SESSIONS) break
  }
}

function avg(nums: number[]): number {
  if (nums.length === 0) return 0
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length)
}

function snapshotOf(s: InternalSession): JaraMediaSessionSnapshot {
  const providers = probeVoiceProviders()
  const vision = getVisionCapability('private')
  return {
    sessionId: s.sessionId,
    userId: s.userId,
    conversationId: s.conversationId,
    callType: s.callType,
    state: s.state,
    muted: s.muted,
    consent: { ...s.consent },
    aiIdentity: publicAIIdentity(s.identity),
    livekit: {
      configured: providers.livekit.configured && Boolean(s.livekitUserToken),
      roomName: s.roomName,
      url: s.livekitUrl,
      userToken: s.livekitUserToken,
      jaraParticipantIdentity: 'jara-ai-participant',
    },
    providers,
    vision,
    createdAt: s.createdAt.toISOString(),
    lastActivityAt: s.lastActivityAt.toISOString(),
    silenceTimeoutSec: s.silenceTimeoutSec,
    interruptions: s.interruptions,
    turnCount: s.turns.length,
    metrics: {
      avgSttMs: avg(s.turns.map((t) => t.sttMs)),
      avgLlmMs: avg(s.turns.map((t) => t.llmMs)),
      avgFirstAudioMs: avg(s.turns.map((t) => t.firstAudioMs)),
      avgTotalMs: avg(s.turns.map((t) => t.totalMs)),
      recentTurns: s.turns.slice(-10),
    },
  }
}

export async function inviteJaraToCall(params: {
  userId: string
  userName?: string
  conversationId?: string | null
  callType: 'audio' | 'video'
  consent: Partial<JaraMediaConsent>
  silenceTimeoutSec?: number
}): Promise<JaraMediaSessionSnapshot> {
  if (!params.userId) throw new Error('Authenticated user required')
  if (params.consent?.transcription !== true) {
    throw new Error('Explicit transcription consent is required before inviting Jara to a call')
  }

  const identity = buildCallIdentity()
  const decision = authorizeAI('send-messages', {
    identity,
    actingForUserId: params.userId,
    subjectUserId: params.userId,
    blocked: false,
    invitedToContext: true,
  })
  if (!decision.allowed) {
    throw new Error(`Jara AI call authorization denied: ${decision.reason}`)
  }

  pruneEndedSessions()
  const sessionId = `jcall_${crypto.randomBytes(12).toString('hex')}`
  const consent: JaraMediaConsent = {
    transcription: true,
    recording: Boolean(params.consent.recording === true),
    retainTranscript: Boolean(params.consent.retainTranscript === true),
  }

  let roomName: string | null = null
  let livekitUrl: string | null = null
  let livekitUserToken: string | null = null
  const lkUrl = (process.env.LIVEKIT_URL || '').trim()
  const lkKey = (process.env.LIVEKIT_API_KEY || '').trim()
  const lkSecret = (process.env.LIVEKIT_API_SECRET || '').trim()
  if (lkUrl && lkKey && lkSecret) {
    roomName = `fc-jara-${sessionId}`
    livekitUrl = lkUrl
    const at = new AccessToken(lkKey, lkSecret, {
      identity: params.userId,
      name: params.userName || 'Caller',
      metadata: JSON.stringify({ callType: params.callType, aiParticipant: 'jara', recording: consent.recording }),
      ttl: 1800,
    })
    at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true })
    livekitUserToken = await at.toJwt()
  }

  const now = new Date()
  const session: InternalSession = {
    sessionId,
    userId: params.userId,
    conversationId: params.conversationId ?? null,
    callType: params.callType,
    state: 'listening',
    muted: false,
    consent,
    identity,
    roomName,
    livekitUrl,
    livekitUserToken,
    createdAt: now,
    lastActivityAt: now,
    silenceTimeoutSec: Math.min(Math.max(Number(params.silenceTimeoutSec || DEFAULT_SILENCE_TIMEOUT_SEC), 30), 900),
    interruptions: 0,
    history: [],
    turns: [],
    activeAbort: null,
  }
  sessions.set(sessionId, session)
  return snapshotOf(session)
}

function getOwnedSession(sessionId: string, userId: string): InternalSession {
  const s = sessions.get(sessionId)
  if (!s) throw Object.assign(new Error('Jara call session not found'), { status: 404 })
  if (s.userId !== userId) throw Object.assign(new Error('Forbidden'), { status: 403 })
  return s
}

export function getJaraCallSession(sessionId: string, userId: string): JaraMediaSessionSnapshot {
  return snapshotOf(getOwnedSession(sessionId, userId))
}

export function listUserJaraCallSessions(userId: string): JaraMediaSessionSnapshot[] {
  const out: JaraMediaSessionSnapshot[] = []
  for (const s of sessions.values()) {
    if (s.userId === userId && s.state !== 'ended') out.push(snapshotOf(s))
  }
  return out
}

export function interruptJaraCall(sessionId: string, userId: string): JaraMediaSessionSnapshot {
  const s = getOwnedSession(sessionId, userId)
  if (s.state === 'ended') return snapshotOf(s)
  if (s.activeAbort) {
    s.activeAbort.abort()
    s.activeAbort = null
  }
  s.interruptions += 1
  s.state = 'interrupted'
  s.lastActivityAt = new Date()
  s.state = 'listening'
  return snapshotOf(s)
}

export function updateJaraCallControl(
  sessionId: string,
  userId: string,
  action: 'mute' | 'unmute' | 'reconnect' | 'silence_timeout' | 'end',
): JaraMediaSessionSnapshot {
  const s = getOwnedSession(sessionId, userId)
  s.lastActivityAt = new Date()
  if (action === 'mute') {
    s.muted = true
  } else if (action === 'unmute') {
    s.muted = false
  } else if (action === 'reconnect') {
    if (s.state !== 'ended') s.state = 'listening'
  } else if (action === 'silence_timeout' || action === 'end') {
    if (s.activeAbort) {
      s.activeAbort.abort()
      s.activeAbort = null
    }
    s.state = 'ended'
    if (!s.consent.retainTranscript) s.history = []
  }
  return snapshotOf(s)
}

const CALL_SYSTEM_PROMPT =
  "You are Jara, FriendConnect's clearly disclosed AI assistant on a live voice/video call. Keep spoken replies concise (1–3 clear sentences), natural, helpful, and never pretend to be human."

export async function processJaraCallTurn(params: {
  sessionId: string
  userId: string
  audioBytes?: Uint8Array
  audioMimeType?: string
  transcript?: string
  language?: string
  imageDataUrl?: string | null
  presentationMode?: boolean
  onStt?: (text: string, sttProvider: 'whisper' | 'client-transcript', sttMs: number) => void
  onToken?: (delta: string) => void
}): Promise<{
  session: JaraMediaSessionSnapshot
  userText: string
  replyText: string
  audioBase64: string | null
  audioMimeType: string
  ttsProvider: 'piper' | 'openai-compatible' | 'browser-fallback' | 'mynah-realtime'
  usedVision: boolean
  visionConfigured: boolean
  visionPermitted: boolean
  visionBlockedReason: string | null
  turnMetrics: JaraTurnMetrics
}> {
  const s = getOwnedSession(params.sessionId, params.userId)
  if (s.state === 'ended') {
    throw Object.assign(new Error('Call session has already ended'), { status: 409 })
  }
  if (!s.consent.transcription) {
    throw Object.assign(new Error('Transcription consent was not granted'), { status: 403 })
  }

  let validatedImageUrl: string | null = null
  if (params.imageDataUrl && params.imageDataUrl.trim()) {
    const check = validateVisionImageDataUrl(params.imageDataUrl)
    if (!check.ok) {
      throw Object.assign(new Error(check.error), { status: 400 })
    }
    validatedImageUrl = check.dataUrl
  }

  if (s.activeAbort) {
    s.activeAbort.abort()
    s.interruptions += 1
  }
  const abort = new AbortController()
  s.activeAbort = abort
  const turnStart = Date.now()
  s.lastActivityAt = new Date()

  let userText = (params.transcript || '').trim()
  let sttMs = 0
  let sttProvider: 'whisper' | 'client-transcript' = 'client-transcript'

  try {
    if (params.audioBytes && params.audioBytes.byteLength > 0) {
      const stt = await transcribeAudio(params.audioBytes, {
        mimeType: params.audioMimeType,
        language: params.language,
        dataClass: 'private',
        signal: abort.signal,
      })
      userText = stt.text
      sttMs = stt.latencyMs
      sttProvider = 'whisper'
    }

    if (!userText) {
      throw Object.assign(new Error('No speech or transcript detected'), { status: 400 })
    }
    params.onStt?.(userText, sttProvider, sttMs)
    if (abort.signal.aborted) {
      throw Object.assign(new Error('Turn interrupted by user'), { status: 499 })
    }

    s.state = 'thinking'
    const llmStart = Date.now()
    const recentHistory = s.history.slice(-10)
    const callMessages = [...recentHistory, { role: 'user' as const, content: userText.slice(0, 1500) }]

    const presentationNote =
      s.callType === 'video' && params.presentationMode
        ? ' This is a full-body office presentation video call where the caller is positioned at presentation distance in formal office attire.'
        : ''
    const visionCap = getVisionCapability('private')
    const visionActivePrompt = `${CALL_SYSTEM_PROMPT}${presentationNote} A live consented camera frame is attached. Comment ONLY on what is genuinely visible (appearance, hairstyle, formal attire, posture, framing, lighting) warmly and respectfully without inventing unseen details.`
    const honestNoVisionPrompt = `${CALL_SYSTEM_PROMPT}${presentationNote}${
      validatedImageUrl
        ? ` IMPORTANT HONESTY RULE: Live visual analysis is NOT active (${visionCap.blockedReason || 'vision model unavailable'}). You CANNOT see their camera frame, hairstyle, outfit, or appearance right now — state that honestly and never guess what they look like.`
        : ''
    }`

    let replyText = ''
    let providerName = 'ai-gateway'
    let usedVision = false

    if (validatedImageUrl && visionCap.configured && visionCap.permitted) {
      try {
        const vr = await aiVisionChat(callMessages, validatedImageUrl, visionActivePrompt, {
          dataClass: 'private',
          signal: abort.signal,
        })
        replyText = vr.content.trim()
        providerName = vr.provider
        usedVision = vr.usedVision
        if (replyText) params.onToken?.(replyText)
      } catch (err) {
        if (err instanceof AIInputRejectedError) {
          throw Object.assign(err, { status: 400 })
        }
        if (abort.signal.aborted) {
          throw Object.assign(new Error('Turn interrupted by user'), { status: 499 })
        }
        // Vision failed: switch cleanly to honest no-vision text completion
        const fallback = params.onToken
          ? await aiChatStream(callMessages, honestNoVisionPrompt, {
              dataClass: 'private',
              onToken: params.onToken,
              signal: abort.signal,
            })
          : await aiChatWithMetadata(callMessages, honestNoVisionPrompt, { dataClass: 'private' })
        replyText = fallback.content.trim()
        providerName = fallback.provider
      }
    } else {
      const aiRes = params.onToken
        ? await aiChatStream(callMessages, honestNoVisionPrompt, {
            dataClass: 'private',
            onToken: params.onToken,
            signal: abort.signal,
          })
        : await aiChatWithMetadata(callMessages, honestNoVisionPrompt, { dataClass: 'private' })
      replyText = aiRes.content.trim()
      providerName = aiRes.provider
    }

    const llmMs = Date.now() - llmStart
    if (abort.signal.aborted) {
      throw Object.assign(new Error('Turn interrupted by user'), { status: 499 })
    }

    s.state = 'speaking'
    // Audio ownership: when a Mynah realtime avatar is enabled WITH
    // JARA_MYNAH_AUDIO=mynah, that avatar speaks on its own RTP track. Running
    // Jara's TTS here too would play the reply twice, so it is skipped. The
    // reply text is still returned for the transcript/subtitles, and any stale
    // `audio=mynah` setting with Mynah disabled cannot silence Jara because
    // `shouldSuppressJaraTts()` also requires the provider to be enabled.
    const tts = shouldSuppressJaraTts()
      ? {
          audio: null,
          mimeType: 'audio/wav',
          provider: 'mynah-realtime' as const,
          local: false,
          firstAudioMs: 0,
          configured: true,
        }
      : await synthesizeSpeech(replyText, {
          language: params.language,
          dataClass: 'private',
          signal: abort.signal,
        })
    if (abort.signal.aborted) {
      throw Object.assign(new Error('Turn interrupted by user'), { status: 499 })
    }

    s.history.push({ role: 'user', content: userText }, { role: 'assistant', content: replyText })
    if (s.history.length > 20) s.history = s.history.slice(-20)

    // Persist transcript ONLY when the user explicitly opted into transcript retention.
    // Camera frames are NEVER stored in the database.
    if (s.consent.retainTranscript) {
      try {
        const { typedDb } = await import('./db-typed')
        await typedDb.message.create({
          data: {
            senderId: s.userId,
            receiverId: JARA_ID,
            content: userText.slice(0, 5000),
            type: 'text',
            status: 'SENT',
          },
        })
        await typedDb.message.create({
          data: {
            senderId: JARA_ID,
            receiverId: s.userId,
            content: replyText.slice(0, 5000),
            type: 'text',
            status: 'SENT',
          },
        })
      } catch {
        // Non-fatal in DB-less unit test environments
      }
    }

    const turnMetrics: JaraTurnMetrics = {
      turnIndex: s.turns.length + 1,
      sttMs,
      llmMs,
      firstAudioMs: tts.firstAudioMs,
      totalMs: Date.now() - turnStart,
      provider: providerName,
      sttProvider,
      ttsProvider: tts.provider,
      interrupted: false,
    }
    s.turns.push(turnMetrics)
    s.state = 'listening'
    s.lastActivityAt = new Date()

    return {
      session: snapshotOf(s),
      userText,
      replyText,
      audioBase64: tts.audio ? tts.audio.toString('base64') : null,
      audioMimeType: tts.mimeType,
      ttsProvider: tts.provider,
      usedVision,
      visionConfigured: visionCap.configured,
      visionPermitted: visionCap.permitted,
      visionBlockedReason: visionCap.blockedReason,
      turnMetrics,
    }
  } catch (err: any) {
    if (sessions.get(params.sessionId)?.state !== 'ended') s.state = 'listening'
    if (err instanceof AIInputRejectedError) {
      throw Object.assign(err, { status: 400 })
    }
    throw err
  } finally {
    if (s.activeAbort === abort) s.activeAbort = null
  }
}

export function _resetJaraMediaSessionsForTest() {
  for (const s of sessions.values()) s.activeAbort?.abort()
  sessions.clear()
}
