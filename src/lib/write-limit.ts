/**
 * Global rate limit for state-changing API requests.
 *
 * Bucketing & anti-bypass design:
 *  - Signed-in callers are bucketed by a SHA-256 prefix of their session cookie
 *    so users behind a shared NAT do not throttle each other.
 *  - Anonymous callers are bucketed by client IP.
 *  - Anti-cookie-rotation guard: an attacker rotating arbitrary bogus
 *    `fc_session=<rand>` cookies from one IP cannot escape rate limiting. Once a
 *    single IP presents more than `MAX_DISTINCT_COOKIES_PER_IP` distinct cookie
 *    digests within one window, additional cookie values from that IP collapse
 *    into the IP bucket (`write:ip:<ip>`).
 */
import { createHash, timingSafeEqual } from 'crypto'

export const WRITE_LIMIT_MAX = 240
export const WRITE_LIMIT_WINDOW_SECONDS = 60
export const MAX_DISTINCT_COOKIES_PER_IP = 32

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const INTERNAL_ROUTE = '/api/jara/respond'

// Bounded in-process tracker mapping client IP -> { expiresAt, digests: Set<string> }
const MAX_TRACKED_IPS = 4096
const ipCookieTracker = new Map<string, { expiresAt: number; digests: Set<string> }>()

function extractIp(forwardedFor: string | null, realIp: string | null): string {
  // X-Forwarded-For is only trustworthy when a trusted reverse proxy is in
  // front (TRUST_PROXY=true) and overwrites/appends it. The right-most hop is
  // the one the trusted proxy appended; anything to its left is client-supplied
  // and can be rotated to escape rate limits. Without a trusted proxy all
  // anonymous callers share one bucket — fail closed, matching clientIp().
  if (process.env.TRUST_PROXY !== 'true') return 'untrusted'
  const hops = (forwardedFor || '').split(',').map((part) => part.trim()).filter(Boolean)
  if (hops.length > 0) return hops[hops.length - 1]
  return (realIp || '').trim() || 'unknown'
}

function recordSessionDigestForIp(ip: string, digest: string, now = Date.now()): boolean {
  if (ip === 'unknown') return true
  const existing = ipCookieTracker.get(ip)
  if (existing && now <= existing.expiresAt) {
    if (existing.digests.has(digest)) return true
    if (existing.digests.size >= MAX_DISTINCT_COOKIES_PER_IP) return false
    existing.digests.add(digest)
    return true
  }
  if (ipCookieTracker.size >= MAX_TRACKED_IPS) {
    for (const [k, v] of ipCookieTracker) {
      if (now > v.expiresAt) ipCookieTracker.delete(k)
    }
    while (ipCookieTracker.size >= MAX_TRACKED_IPS) {
      const oldest = ipCookieTracker.keys().next().value
      if (oldest === undefined) break
      ipCookieTracker.delete(oldest)
    }
  }
  ipCookieTracker.set(ip, {
    expiresAt: now + WRITE_LIMIT_WINDOW_SECONDS * 1000,
    digests: new Set([digest]),
  })
  return true
}

export function isMutatingApiRequest(method: string, pathname: string): boolean {
  return pathname.startsWith('/api/') && MUTATING.has(method.toUpperCase())
}

function resolveInternalSecret(): string {
  return (
    process.env.SOCKET_INTERNAL_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    (process.env.NODE_ENV !== 'production' ? 'friendconnect-dev-secret-change-in-production' : '')
  )
}

/** True only when the header equals the secret the internal route itself accepts. */
export function isInternalCallback(pathname: string, provided: string | null): boolean {
  if (pathname !== INTERNAL_ROUTE || !provided) return false
  const expected = resolveInternalSecret()
  if (!expected) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Resolve the rate-limit bucket key.
 * - Never includes the raw session token.
 * - Collapses cookie-rotation attacks from a single IP back to `write:ip:<ip>`.
 */
export function writeLimitKey(cookieHeader: string | null, forwardedFor: string | null, realIp: string | null): string {
  const ip = extractIp(forwardedFor, realIp)
  const raw = cookieHeader || ''
  const match =
    raw.match(/(?:^|;\s*)fc_session=([^;]+)/) ||
    raw.match(/(?:^|;\s*)(?:__Secure-)?next-auth\.session-token=([^;]+)/)
  if (match && match[1]) {
    const digest = createHash('sha256').update(match[1]).digest('hex').slice(0, 32)
    if (recordSessionDigestForIp(ip, digest)) {
      return `write:session:${digest}`
    }
    return `write:ip:${ip}`
  }
  return `write:ip:${ip}`
}
