/**
 * Mint the *Jara participant* token for an SFU room.
 *
 * Kept separate from the route handler so it is unit-testable without a
 * Next.js runtime: the tests mint a token with throwaway keys and verify the
 * signed claims/grants with `TokenVerifier`.
 *
 * Capability flags (explicit, audited at the call site):
 *   canListen — grant subscribe so JARA can HEAR the room (required for
 *     hands-free voice turn-taking in live calls). Spectating participants
 *     already receive these tracks; JARA-as-participant needs the grant.
 *   Data-channel publish is NEVER granted — JARA speaks by publishing media
 *     tracks and by sending ordinary conversation messages, never raw data.
 */
import { AccessToken } from 'livekit-server-sdk'

export const JARA_PARTICIPANT_TTL_SECONDS = 60 * 60 // 1 hour, matches /api/calls/group

export interface JaraParticipantTokenParams {
  apiKey: string
  apiSecret: string
  roomName: string
  /** Jara's stable identity (JARA_ID). Passed in so the route owns the constant. */
  identity: string
  /** Display name shown to other participants. */
  name?: string
  ttlSeconds?: number
  /**
   * Explicitly audited opt-in to subscribe (hear) the room. Defaults to false.
   * Callers that enable listening MUST write an audit entry (see
   * /api/livekit/jara-participant).
   */
  canListen?: boolean
}

export async function mintJaraParticipantToken({
  apiKey,
  apiSecret,
  roomName,
  identity,
  name = 'Jara · AI Assistant',
  ttlSeconds = JARA_PARTICIPANT_TTL_SECONDS,
  canListen = false,
}: JaraParticipantTokenParams): Promise<string> {
  const at = new AccessToken(apiKey, apiSecret, {
    identity,
    name,
    ttl: ttlSeconds,
    metadata: JSON.stringify({ isAI: true, label: name, participantKind: 'jara-ai' }),
  })
  at.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: true,
    canSubscribe: canListen,
    canPublishData: false,
  })
  return at.toJwt()
}
