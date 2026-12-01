/**
 * POST /api/livekit/jara-participant
 *
 * Mints a LiveKit token that lets the *Jara AI participant* join a conversation's
 * group-call room (`fc-<conversationId>`) and publish Jara's avatar video and
 * voice tracks to every authorized member already in the room.
 *
 * Authorization (all required):
 *   1. An authenticated session.
 *   2. The requester can send messages in the conversation (membership + block
 *      checks) — the same rule that governs messaging and the user-facing
 *      group-call token.
 *   3. Jara is enabled for calls (Super-Admin calls kill switch via
 *      `assertJaraEnabled('calls')`).
 *   4. Jara is an explicitly added participant of THIS conversation — AI never
 *      joins a call it was not invited into by a member who could already
 *      message it, and never reads or speaks in rooms it is not part of.
 *
 * Least privilege for the minted credential: publish-only, one room, 1h TTL,
 * no data-channel access. The room itself is created idempotently (same as the
 * user-facing group-call route); failures there are non-fatal because LiveKit
 * auto-creates rooms on first join in default configurations.
 */
import { NextRequest } from 'next/server'
import { RoomServiceClient } from 'livekit-server-sdk'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { db } from '@/lib/db'
import { canSendMessage } from '@/lib/authz'
import { assertJaraEnabled } from '@/lib/jara-admin'
import { JARA_ID } from '@/lib/jara'
import { handleRouteError } from '@/lib/api-errors'
import { mintJaraParticipantToken } from '@/lib/livekit-jara-token'

export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)

  let body: { conversationId?: unknown }
  try {
    body = await req.json()
  } catch {
    return errorJson('Invalid JSON', 400)
  }
  const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : ''
  if (!conversationId || conversationId.length > 191) return errorJson('conversationId required', 400)

  const access = await canSendMessage(me.id, { conversationId }).catch(() => ({ allowed: false, reason: 'error' }))
  if (!access.allowed) {
    return errorJson(access.reason === 'blocked' ? 'Call not permitted in this conversation' : 'Not a conversation member', 403)
  }

  try {
    await assertJaraEnabled('calls')
  } catch (error) {
    const candidate = error as { status?: number; code?: string; message?: string }
    if (candidate?.code === 'JARA_CALLS_DISABLED') return errorJson('Jara calls are disabled by a Super Admin.', 403)
    if (candidate?.status === 503) return errorJson('Jara AI is currently disabled by a Super Admin.', 503)
    return handleRouteError(error, 'POST /api/livekit/jara-participant (calls gate)')
  }

  // Jara must be an explicitly added participant of this conversation —
  // the same gate that authorizes her messaging anywhere.
  const jaraMember = await db.conversationMember
    .findUnique({
      where: { conversationId_userId: { conversationId, userId: JARA_ID } },
      select: { conversationId: true },
    })
    .catch(() => null)
  if (!jaraMember) {
    return errorJson('Jara is not a participant in this conversation. Add Jara to the conversation before bringing her into the call.', 409)
  }

  const wsUrl = process.env.LIVEKIT_URL || process.env.NEXT_PUBLIC_LIVEKIT_URL
  const apiKey = process.env.LIVEKIT_API_KEY
  const apiSecret = process.env.LIVEKIT_API_SECRET
  if (!wsUrl || !apiKey || !apiSecret) {
    return errorJson('LiveKit not configured. Set LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET.', 503)
  }

  const roomName = `fc-${conversationId}`
  try {
    const roomService = new RoomServiceClient(wsUrl, apiKey, apiSecret)
    await roomService.createRoom({ name: roomName, emptyTimeout: 10 * 60 })
    // Single-publisher grant: if Jara is already in the room (published from
    // another member's device), do NOT mint another publish token — duplicate
    // identities in LiveKit kick each other and would flip the avatar/audio
    // back and forth for everyone. The requester becomes a spectator and
    // simply receives the existing tracks.
    try {
      const participants = await roomService.listParticipants(roomName)
      if (participants.some((p) => p.identity === JARA_ID)) {
        return json(
          { error: 'Jara is already presenting in this call (published from another participant device). You are receiving her tracks.', alreadyInCall: true },
          409,
        )
      }
    } catch {
      // listParticipants may fail on older SFUs or without room-service perms;
      // LiveKit's duplicate-identity handling is the backstop, so proceed.
    }
  } catch {
    // Room might already exist — fine. If LiveKit is unreachable the token
    // mint still succeeds and the client reports the join failure honestly.
  }

  try {
    const token = await mintJaraParticipantToken({ apiKey, apiSecret, roomName, identity: JARA_ID })
    return json({ token, url: wsUrl, roomName, identity: JARA_ID, isAI: true, name: 'Jara · AI Assistant' })
  } catch (error) {
    return handleRouteError(error, 'POST /api/livekit/jara-participant (token mint)')
  }
}
