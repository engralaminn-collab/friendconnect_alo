/**
 * Unit tests for the Jara LiveKit participant token. These run without an SFU.
 * They verify exactly what the minted credential authorizes: publish-only in one
 * room, AI identity metadata, bounded TTL, and tamper rejection — the same
 * properties the integration/CI runtime jobs check against a live SFU.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { TokenVerifier } from 'livekit-server-sdk'
import { mintJaraParticipantToken, JARA_PARTICIPANT_TTL_SECONDS } from '../../src/lib/livekit-jara-token'

const apiKey = 'test-key-0123456789'
const apiSecret = 'test-secret-0123456789abcdef0123456789abcdef'

test('mints a publish-only, single-room, AI-identified token for Jara', async () => {
  const jwt = await mintJaraParticipantToken({
    apiKey,
    apiSecret,
    roomName: 'fc-conv-123',
    identity: 'jara-ai-system-001',
  })
  const verifier = new TokenVerifier(apiKey, apiSecret)
  const claims = await verifier.verify(jwt)
  assert.equal(claims.sub, 'jara-ai-system-001')
  const grant = (claims as any).video
  assert.equal(grant?.room, 'fc-conv-123')
  assert.equal(grant?.roomJoin, true)
  assert.equal(grant?.canPublish, true)
  assert.equal(grant?.canSubscribe, false, 'Default credential must not subscribe; listening is an explicit opt-in')
  assert.equal(grant?.canPublishData, false, 'Jara credential must not publish data messages')
  // AI disclosure rides along in participant metadata — every client can render the badge.
  const meta = JSON.parse((claims as any).metadata ?? '{}')
  assert.equal(meta.isAI, true)
  assert.equal(meta.participantKind, 'jara-ai')
  // name is carried for display
  assert.equal((claims as any).name, 'Jara · AI Assistant')
  // bounded validity window (~1h): nbf..exp
  const nbf = (claims as any).nbf as number
  const exp = (claims as any).exp as number
  assert.equal(exp - nbf, JARA_PARTICIPANT_TTL_SECONDS)
})

test('canListen opts in to subscribe explicitly; data publish is never granted', async () => {
  const jwt = await mintJaraParticipantToken({
    apiKey,
    apiSecret,
    roomName: 'fc-conv-listen',
    identity: 'jara-ai-system-001',
    canListen: true,
  })
  const verifier = new TokenVerifier(apiKey, apiSecret)
  const claims = await verifier.verify(jwt)
  const grant = (claims as any).video
  assert.equal(grant?.canSubscribe, true, 'Listening grant must enable subscribe')
  assert.equal(grant?.canPublish, true)
  assert.equal(grant?.canPublishData, false, 'Data publish stays denied even with listening')
})

test('tokens for different rooms are not interchangeable', async () => {
  const a = await mintJaraParticipantToken({ apiKey, apiSecret, roomName: 'fc-room-a', identity: 'jara-ai-system-001' })
  const verifier = new TokenVerifier(apiKey, apiSecret)
  const claims = await verifier.verify(a)
  assert.equal((claims as any).video?.room, 'fc-room-a')
})

test('a tampered token is rejected', async () => {
  const jwt = await mintJaraParticipantToken({
    apiKey,
    apiSecret,
    roomName: 'fc-conv-123',
    identity: 'jara-ai-system-001',
  })
  const verifier = new TokenVerifier(apiKey, apiSecret)
  await assert.rejects(verifier.verify(`${jwt.slice(0, -4)}XXXX`))
})

test('a wrong secret is rejected', async () => {
  const jwt = await mintJaraParticipantToken({
    apiKey,
    apiSecret,
    roomName: 'fc-conv-123',
    identity: 'jara-ai-system-001',
  })
  const verifier = new TokenVerifier(apiKey, 'different-secret-0123456789abcdef0123456789')
  await assert.rejects(verifier.verify(jwt))
})
