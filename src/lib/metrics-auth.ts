/**
 * Shared authorization predicate for metrics-style endpoints.
 *
 * Prometheus scrapers cannot hold a session cookie, so access is granted one
 * of two ways:
 *   1. `Authorization: Bearer $METRICS_TOKEN` (preferred for scrapers), or
 *   2. an admin / super-admin session (for humans poking at it in a browser).
 * If METRICS_TOKEN is unset, only admin sessions are accepted.
 *
 * Comparison is constant-time and length-safe: a mismatch does not short-circuit
 * on the first differing byte, so the token cannot be recovered from response
 * timing.
 */
import { getSessionUser } from '@/lib/session'
import { timingSafeEqual } from 'node:crypto'

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) {
    // Still compare something of equal length so the mismatch is not free.
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

export function bearerMetricsToken(req: Request): boolean {
  const expected = process.env.METRICS_TOKEN
  if (!expected) return false
  const auth = req.headers.get('authorization') || ''
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  return secretsMatch(provided, expected)
}

export async function isMetricsAuthorized(req: Request): Promise<boolean> {
  if (bearerMetricsToken(req)) return true
  const me = await getSessionUser().catch(() => null)
  return !!me && (me.role === 'admin' || me.role === 'superadmin')
}
