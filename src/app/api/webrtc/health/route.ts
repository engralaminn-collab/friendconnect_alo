import { json } from '@/lib/serialize'
import { isTurnConfigured, STUN_SERVERS, TURN_REALM } from '@/lib/ice'
import { isRedisAvailable } from '@/lib/cache'
import { isEmailConfigured } from '@/lib/email'

// GET /api/webrtc/health — public WebRTC subsystem health (no secrets)
export async function GET() {
  const checks: Record<string, string> = {}
  try {
    const base =
      process.env.SOCKET_INTERNAL_URL ||
      `http://127.0.0.1:${process.env.SOCKET_PORT || '3003'}`
    const url = `${base.replace(/\/+$/, '')}/health`
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 2000)
    const res = await fetch(url, { signal: ac.signal }).catch(() => null)
    clearTimeout(t)
    checks.signaling = res && res.ok ? 'ok' : 'error'
  } catch {
    checks.signaling = 'error'
  }

  checks.stun = STUN_SERVERS.length > 0 ? 'ok' : 'unconfigured'
  checks.turn = isTurnConfigured() ? 'ok' : 'unconfigured'
  checks.redis = isRedisAvailable() ? 'ok' : 'unconfigured'
  checks.email = isEmailConfigured() ? 'ok' : 'unconfigured'
  checks.turnRealm = TURN_REALM

  const coreHealthy = checks.signaling === 'ok' && checks.stun === 'ok'
  const turnMissing = checks.turn !== 'ok'
  const requireTurn = process.env.WEBRTC_REQUIRE_TURN === 'true'

  // Unhealthy core subsystems (signaling down / STUN unavailable) MUST ALWAYS
  // return 503 — never masked as 200 degraded just because TURN is also unset.
  const status = !coreHealthy
    ? 'unhealthy'
    : turnMissing
      ? 'degraded'
      : 'healthy'
  const httpStatus = !coreHealthy || (turnMissing && requireTurn) ? 503 : 200

  return json(
    {
      status,
      checks,
      warning: !coreHealthy
        ? 'Signaling or STUN subsystem is unavailable — WebRTC calls cannot connect.'
        : turnMissing
          ? 'TURN not configured — calls across strict NATs/different ISPs may fail. Set TURN_SERVERS + TURN_USERNAME/PASSWORD or TURN_SECRET.'
          : null,
      timestamp: new Date().toISOString(),
    },
    httpStatus,
  )
}
