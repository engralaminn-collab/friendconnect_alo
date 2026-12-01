/**
 * Mint the *Jara participant* token for an SFU room.
 *
 * Kept separate from the route handler so it is unit-testable without a
 * Next.js runtime: the tests mint a token with throwaway keys and verify the
 * signed claims/grants with `TokenVerifier`.
 *
 * The token grants ONLY what a media-source participant needs:
 *   roomJoin + canPublish (audio/video) in the one room.
 * It deliberately grants NO subscribe and NO data-channel access — Jara is
 * heard and seen; she does not eavesdrop on the room's other tracks or send
 * data messages from this credential. Listening/turn-taking, when implemented,
 * must mint a separate, explicitly-audited grant.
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
}

export async function mintJaraParticipantToken({
  apiKey,
  apiSecret,
  roomName,
  identity,
  name = 'Jara · AI Assistant',
  ttlSeconds = JARA_PARTICIPANT_TTL_SECONDS,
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
    canSubscribe: false,
    canPublishData: false,
  })
  return at.toJwt()
}
