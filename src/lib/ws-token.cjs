'use strict'

/**
 * Short-lived, HMAC-signed, session-bound WebSocket authentication tokens.
 *
 * Replaces returning the raw 30-day `fc_session` database token from
 * `/api/auth/token` and `/api/auth/ws-token`. A leaked WS token:
 *  - expires automatically after `WS_TOKEN_TTL_SECONDS` (default 5 minutes),
 *  - is scoped to `typ: 'ws'` and cannot be replayed as an HTTP `fc_session` cookie,
 *  - remains bound to `Session.id` (`sid`), so revoking the session immediately
 *    invalidates the token on handshake and on periodic revalidation.
 */

const { createHmac, timingSafeEqual } = require('crypto')

const DEV_SECRET = 'friendconnect-dev-secret-change-in-production'
const WS_TOKEN_PREFIX = 'fcws'
const WS_TOKEN_TTL_SECONDS = 300 // 5 minutes

function resolveWsTokenSecret() {
  const secret =
    process.env.WS_TOKEN_SECRET ||
    process.env.SOCKET_INTERNAL_SECRET ||
    process.env.NEXTAUTH_SECRET
  if (secret && secret.length > 0) return secret
  if (process.env.NODE_ENV === 'production') {
    throw new Error('WS_TOKEN_SECRET or NEXTAUTH_SECRET is required in production')
  }
  return DEV_SECRET
}

function sign(payloadB64) {
  return createHmac('sha256', resolveWsTokenSecret())
    .update(`${WS_TOKEN_PREFIX}.${payloadB64}`)
    .digest('base64url')
}

function mintWsToken({ userId, sessionId, ttlSeconds = WS_TOKEN_TTL_SECONDS, nowMs = Date.now() }) {
  if (!userId || !sessionId) {
    throw new Error('mintWsToken requires userId and sessionId')
  }
  const iat = Math.floor(nowMs / 1000)
  const exp = iat + Math.max(30, Math.min(3600, Math.floor(ttlSeconds)))
  const payload = { typ: 'ws', uid: String(userId), sid: String(sessionId), iat, exp }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = sign(payloadB64)
  return {
    token: `${WS_TOKEN_PREFIX}.${payloadB64}.${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    expiresIn: exp - iat,
  }
}

function verifyWsToken(token, nowMs = Date.now()) {
  if (typeof token !== 'string' || !token.startsWith(`${WS_TOKEN_PREFIX}.`)) return null
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== WS_TOKEN_PREFIX) return null
  const [, payloadB64, providedSig] = parts
  if (!payloadB64 || !providedSig) return null

  let expectedSig
  try {
    expectedSig = sign(payloadB64)
  } catch {
    return null
  }
  const a = Buffer.from(providedSig, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null

  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || payload.typ !== 'ws') return null
  if (typeof payload.uid !== 'string' || !payload.uid) return null
  if (typeof payload.sid !== 'string' || !payload.sid) return null
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null
  if (payload.exp * 1000 <= nowMs) return null

  return {
    userId: payload.uid,
    sessionId: payload.sid,
    iat: typeof payload.iat === 'number' ? payload.iat : 0,
    exp: payload.exp,
  }
}

module.exports = {
  WS_TOKEN_PREFIX,
  WS_TOKEN_TTL_SECONDS,
  mintWsToken,
  verifyWsToken,
}
