/**
 * Shared IP-based rate-limit budgeting for HTTP routes.
 *
 * Background: `clientIp()` (src/lib/auth.ts) intentionally returns the constant
 * `'direct'` when no trusted reverse proxy is configured, rather than trusting a
 * client-supplied `X-Forwarded-For`. Keying a rate limiter off that constant
 * produces ONE bucket shared by every visitor: a single abusive client can
 * exhaust it and lock out all legitimate registrations/logins (an availability
 * failure, albeit a fail-closed one).
 *
 * Policy implemented here:
 *   - Behind a trusted proxy (clientIp returns a real IP), the caller's base
 *     limit applies per real IP.
 *   - Without a trusted proxy (shared `'direct'` bucket), the shared bucket is
 *     raised by `DIRECT_BUCKET_MULTIPLIER` so it acts as a coarse global abuse
 *     ceiling rather than a lockout. Brute-force protection in this mode is
 *     provided by the per-identifier limiter below.
 *   - `perIdentifierKey` produces a keyed bucket for a normalised credential
 *     identifier (email/username) regardless of source IP, so targeted
 *     credential stuffing against one account is capped even behind proxies or
 *     via the shared `'direct'` bucket. The raw identifier never appears in the
 *     key — only a SHA-256 prefix.
 */
import { createHash } from 'crypto'

export const DIRECT_SHARED_IP = 'direct'

/** How much larger the shared untrusted-proxy bucket is than the per-IP limit. */
export const DIRECT_BUCKET_MULTIPLIER = 20

export interface ScopedBucket {
  /** Bucket key without the route prefix. */
  bucket: string
  limit: number
  windowSeconds: number
  /** True when this is the shared untrusted-proxy ceiling rather than a per-IP bucket. */
  isSharedFallback: boolean
}

/**
 * Resolve the bucket for an IP-scoped limit.
 *
 * @param ip           output of clientIp(); may be 'direct' or a real IP
 * @param baseLimit    per-IP limit used behind a trusted proxy
 * @param windowSeconds fixed window for the bucket
 */
export function scopedIpLimit(
  ip: string | null | undefined,
  baseLimit: number,
  windowSeconds: number,
): ScopedBucket {
  const value = (ip || '').trim()
  if (!value || value === DIRECT_SHARED_IP) {
    return {
      bucket: 'untrusted-shared',
      limit: Math.max(baseLimit, baseLimit * DIRECT_BUCKET_MULTIPLIER),
      windowSeconds,
      isSharedFallback: true,
    }
  }
  return { bucket: value, limit: baseLimit, windowSeconds, isSharedFallback: false }
}

/**
 * Stable, non-reversible bucket key for an account identifier.
 * Normalises case/whitespace; returns null when the identifier is empty.
 */
export function perIdentifierKey(prefix: string, identifier: string | null | undefined): string | null {
  const normalized = String(identifier ?? '').trim().toLowerCase()
  if (!normalized) return null
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 24)
  return `${prefix}:${digest}`
}
