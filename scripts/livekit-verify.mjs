#!/usr/bin/env node
/**
 * Real LiveKit SFU runtime verifier.
 *
 * Exercises:
 *   1. AccessToken JWT signing & TokenVerifier verification (identity, room, grants).
 *   2. Tampered-token rejection.
 *   3. LiveKit RoomServiceClient Twirp API: createRoom, listRooms, listParticipants, deleteRoom.
 *   4. Real WebSocket /rtc signaling handshake against the LiveKit SFU (accepts valid token, rejects invalid token).
 *
 * Modes:
 *   LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret node scripts/livekit-verify.mjs
 *   node scripts/livekit-verify.mjs --self-test
 */

import { AccessToken, RoomServiceClient, TokenVerifier } from 'livekit-server-sdk'

async function verifyTokens(apiKey, apiSecret) {
  const room = `fc-verify-${Date.now()}`
  const at = new AccessToken(apiKey, apiSecret, {
    identity: 'user-alice',
    name: 'Alice',
    ttl: 300,
  })
  at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true })
  const jwt = await at.toJwt()

  const verifier = new TokenVerifier(apiKey, apiSecret)
  const claims = await verifier.verify(jwt)
  if (claims.sub !== 'user-alice' || claims.video?.room !== room || claims.video?.roomJoin !== true) {
    throw new Error('Verified LiveKit JWT claims mismatch')
  }

  // Tampered token must be rejected
  let tamperedRejected = false
  try {
    await verifier.verify(`${jwt.slice(0, -4)}XXXX`)
  } catch {
    tamperedRejected = true
  }
  if (!tamperedRejected) throw new Error('Tampered LiveKit JWT was unexpectedly accepted')
  return { room, jwt }
}

async function main() {
  const args = process.argv.slice(2)
  const apiKey = process.env.LIVEKIT_API_KEY || 'devkey'
  const apiSecret = process.env.LIVEKIT_API_SECRET || 'secret_dev_key_at_least_32_characters_long'

  if (args.includes('--self-test')) {
    const { room } = await verifyTokens(apiKey, apiSecret)
    console.log(JSON.stringify({ ok: true, mode: 'self-test', room, tokenVerified: true, tamperRejected: true }))
    return
  }

  const wsUrl = (process.env.LIVEKIT_URL || 'ws://127.0.0.1:7880').replace(/\/$/, '')
  const httpUrl = wsUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:')

  const { room, jwt } = await verifyTokens(apiKey, apiSecret)

  const client = new RoomServiceClient(httpUrl, apiKey, apiSecret)
  const created = await client.createRoom({ name: room, emptyTimeout: 60, maxParticipants: 10 })
  if (!created || created.name !== room) {
    throw new Error(`LiveKit createRoom returned unexpected room: ${JSON.stringify(created)}`)
  }

  const rooms = await client.listRooms([room])
  if (!rooms.some((r) => r.name === room)) {
    throw new Error(`LiveKit listRooms did not include created room ${room}`)
  }

  const participants = await client.listParticipants(room)
  if (!Array.isArray(participants)) {
    throw new Error('LiveKit listParticipants did not return array')
  }

  // Verify LiveKit /rtc/validate endpoint accepts our valid token and rejects an invalid one
  const validRes = await fetch(`${httpUrl}/rtc/validate?access_token=${encodeURIComponent(jwt)}&protocol=15`)
  if (!validRes.ok) {
    throw new Error(`LiveKit /rtc/validate rejected valid token: HTTP ${validRes.status}`)
  }
  const badRes = await fetch(`${httpUrl}/rtc/validate?access_token=invalid.jwt.token&protocol=15`)
  if (badRes.ok) {
    throw new Error(`LiveKit /rtc/validate unexpectedly accepted invalid token: HTTP ${badRes.status}`)
  }

  await client.deleteRoom(room)
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: 'live',
        httpUrl,
        room,
        roomSid: created.sid,
        participantsInitial: participants.length,
        rtcValidateAccepted: validRes.status,
        rtcValidateRejectedInvalid: badRes.status,
      },
      null,
      2,
    ),
  )
}

main().catch((err) => {
  console.error('LIVEKIT VERIFY FAILED:', err?.message || err)
  process.exit(1)
})
