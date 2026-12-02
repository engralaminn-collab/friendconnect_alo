/**
 * Outbound URL & SSRF validation helpers.
 *
 * Used by push subscription/delivery, external webhook callbacks, and external
 * search/provider checks to block requests to localhost, loopback, link-local,
 * cloud metadata, private LAN ranges, internal hostnames, and DNS-rebinding
 * targets (both IPv4 and IPv6).
 */

import dns from 'node:dns/promises'
import https from 'node:https'
import net from 'node:net'

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<Array<{ address: string; family: number }>>

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data',
])

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.corp',
  '.intranet',
]

/** Parse an IPv4 dotted-quad into an unsigned 32-bit integer, or null if invalid. */
function parseIpv4(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    n = (n << 8) | octet
  }
  return n >>> 0
}

function inIpv4Cidr(ipNum: number, baseIp: string, prefixLen: number): boolean {
  const base = parseIpv4(baseIp)
  if (base === null) return false
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0
  return (ipNum & mask) === (base & mask)
}

/** Expand an IPv6 address (with or without embedded IPv4) into 8 16-bit groups. */
function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase().trim()
  // Strip optional zone ID (%eth0)
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx)
  if (!addr) return null

  // Handle IPv4-embedded suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIpv4(addr.slice(lastColon + 1))
    if (ipv4 === null) return null
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16)
    const lo = (ipv4 & 0xffff).toString(16)
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (halves.length === 2 && missing < 1) return null

  const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left
  if (full.length !== 8) return null

  const groups: number[] = []
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    groups.push(parseInt(g, 16))
  }
  return groups
}

/** True when `ip` is in any loopback, private, link-local, CGNAT, ULA, multicast, or reserved range. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '')
  const family = net.isIP(cleaned)
  if (family === 4) {
    const n = parseIpv4(cleaned)
    if (n === null) return true
    return (
      inIpv4Cidr(n, '0.0.0.0', 8) ||       // "this" network
      inIpv4Cidr(n, '10.0.0.0', 8) ||      // RFC1918 private
      inIpv4Cidr(n, '100.64.0.0', 10) ||   // CGNAT
      inIpv4Cidr(n, '127.0.0.0', 8) ||     // loopback
      inIpv4Cidr(n, '169.254.0.0', 16) ||  // link-local / cloud metadata (169.254.169.254)
      inIpv4Cidr(n, '172.16.0.0', 12) ||   // RFC1918 private
      inIpv4Cidr(n, '192.0.0.0', 24) ||    // IETF protocol assignments
      inIpv4Cidr(n, '192.0.2.0', 24) ||    // TEST-NET-1
      inIpv4Cidr(n, '192.168.0.0', 16) ||  // RFC1918 private
      inIpv4Cidr(n, '198.18.0.0', 15) ||   // benchmark
      inIpv4Cidr(n, '198.51.100.0', 24) || // TEST-NET-2
      inIpv4Cidr(n, '203.0.113.0', 24) ||  // TEST-NET-3
      inIpv4Cidr(n, '224.0.0.0', 4) ||     // multicast
      inIpv4Cidr(n, '240.0.0.0', 4)        // reserved + broadcast
    )
  }

  if (family === 6) {
    const g = parseIpv6Groups(cleaned)
    if (!g) return true
    const isAllZero = g.every((v) => v === 0)
    if (isAllZero) return true // :: unspecified
    const isLoopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1
    if (isLoopback) return true // ::1 loopback
    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    const isIpv4Mapped =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff
    if (isIpv4Mapped) {
      const ipv4Num = ((g[6] << 16) | g[7]) >>> 0
      const dotted = [
        (ipv4Num >>> 24) & 255,
        (ipv4Num >>> 16) & 255,
        (ipv4Num >>> 8) & 255,
        ipv4Num & 255,
      ].join('.')
      return isPrivateOrReservedIp(dotted)
    }
    // IPv4-compatible deprecated ::a.b.c.d
    const isIpv4Compat = g.slice(0, 6).every((v) => v === 0)
    if (isIpv4Compat) return true
    // NAT64 well-known prefix 64:ff9b::/96 -> check embedded IPv4
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const ipv4Num = ((g[6] << 16) | g[7]) >>> 0
      const dotted = [
        (ipv4Num >>> 24) & 255,
        (ipv4Num >>> 16) & 255,
        (ipv4Num >>> 8) & 255,
        ipv4Num & 255,
      ].join('.')
      return isPrivateOrReservedIp(dotted)
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true
    // Site-local deprecated fec0::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true
    // Discard-only 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true
    // Documentation 2001:db8::/32
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true
    return false
  }

  // Non-IP strings are treated conservatively as unsafe unless resolved.
  return true
}

export function isLocalOrInternalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host) return true
  if (BLOCKED_HOSTNAMES.has(host)) return true
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true
  // Single-label hostnames (e.g. "redis", "mysql", "app", "socket", "metadata") are internal.
  if (net.isIP(host) === 0 && !host.includes('.')) return true
  // Numeric-only IP encodings (decimal / octal / hex IPv4 bypasses like http://2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true
  return false
}

export interface UrlValidationOptions {
  requireHttps?: boolean
  resolveDns?: boolean
  lookup?: LookupFn
  allowedPorts?: number[]
}

export type UrlValidationResult =
  | { ok: true; url: URL; resolvedAddresses: string[] }
  | { ok: false; reason: string }

export async function validateExternalUrl(
  rawUrl: unknown,
  options: UrlValidationOptions = {},
): Promise<UrlValidationResult> {
  const { requireHttps = true, resolveDns = true, lookup = dns.lookup as unknown as LookupFn, allowedPorts } = options

  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
    return { ok: false, reason: 'Invalid URL' }
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: 'Malformed URL' }
  }

  if (requireHttps) {
    if (parsed.protocol !== 'https:') return { ok: false, reason: 'Only HTTPS endpoints are permitted' }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'Only HTTP(S) endpoints are permitted' }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs with embedded credentials are not permitted' }
  }

  if (allowedPorts && allowedPorts.length > 0) {
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
    if (!allowedPorts.includes(port)) {
      return { ok: false, reason: 'Disallowed target port' }
    }
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname) return { ok: false, reason: 'Missing hostname' }

  const ipFamily = net.isIP(hostname)
  if (ipFamily !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      return { ok: false, reason: 'Private, loopback, or reserved IP addresses are not permitted' }
    }
    return { ok: true, url: parsed, resolvedAddresses: [hostname] }
  }

  if (isLocalOrInternalHostname(hostname)) {
    return { ok: false, reason: 'Local or internal hostnames are not permitted' }
  }

  if (!resolveDns) {
    return { ok: true, url: parsed, resolvedAddresses: [] }
  }

  try {
    const records = await lookup(hostname, { all: true, verbatim: true })
    if (!Array.isArray(records) || records.length === 0) {
      return { ok: false, reason: 'Hostname could not be resolved' }
    }
    const addresses: string[] = []
    for (const rec of records) {
      if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
        return { ok: false, reason: 'Hostname resolves to a private, loopback, or reserved IP address' }
      }
      addresses.push(rec.address)
    }
    return { ok: true, url: parsed, resolvedAddresses: addresses }
  } catch {
    return { ok: false, reason: 'DNS resolution failed for target hostname' }
  }
}

/**
 * Fetch an external URL safely: validates target + DNS, blocks redirects (or
 * re-validates every redirect hop), enforces timeout and response size cap.
 */
export async function safeOutboundFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: UrlValidationOptions & {
    timeoutMs?: number
    maxRedirects?: number
    maxBytes?: number
    fetchImpl?: typeof fetch
  } = {},
): Promise<{ response: Response; bodyText: string }> {
  const {
    timeoutMs = 8000,
    maxRedirects = 0,
    maxBytes = 1024 * 1024,
    fetchImpl = fetch,
    ...valOpts
  } = options

  let currentUrl = rawUrl
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const check = await validateExternalUrl(currentUrl, valOpts)
    if (!check.ok) {
      throw new Error(`Blocked outbound URL: ${check.reason}`)
    }
    const res = await fetchImpl(check.url.toString(), {
      ...init,
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location || hop >= maxRedirects) {
        throw new Error('Blocked outbound URL: redirects are not permitted')
      }
      currentUrl = new URL(location, check.url).toString()
      continue
    }
    const reader = res.body?.getReader()
    if (!reader) {
      const text = await res.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error('Outbound response exceeded maximum size limit')
      }
      return { response: res, bodyText: text }
    }
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error('Outbound response exceeded maximum size limit')
        }
        chunks.push(value)
      }
    }
    const bodyText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
    return { response: res, bodyText }
  }
  throw new Error('Blocked outbound URL: too many redirects')
}

/**
 * Create an `https.Agent` whose DNS lookup is pinned to already-validated
 * public IP address(es) for `expectedHostname`. This closes the DNS-rebinding
 * TOCTOU gap between `validateExternalUrl()` and the actual TLS socket connect
 * (for example inside `web-push`, which performs its own `https.request`).
 */
export function createPinnedHttpsAgent(
  expectedHostname: string,
  resolvedAddresses: readonly string[],
): https.Agent {
  const normalizedExpected = expectedHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const validEntries = resolvedAddresses
    .map((addr) => addr.trim().replace(/^\[|\]$/g, ''))
    .filter((addr) => {
      const family = net.isIP(addr)
      return (family === 4 || family === 6) && !isPrivateOrReservedIp(addr)
    })
    .map((address) => ({ address, family: net.isIP(address) as 4 | 6 }))

  if (!normalizedExpected || validEntries.length === 0) {
    throw new Error('Cannot create pinned HTTPS agent without a validated public IP address')
  }

  return new https.Agent({
    keepAlive: false,
    lookup(hostname, options, callback) {
      const cb = typeof options === 'function' ? options : callback
      const opts = typeof options === 'object' && options !== null ? options : {}
      const reqHost = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
      if (reqHost !== normalizedExpected) {
        cb(new Error(`Blocked outbound lookup for unexpected host: ${reqHost}`), '', 4)
        return
      }
      const requestedFamily = typeof opts.family === 'number' && (opts.family === 4 || opts.family === 6) ? opts.family : 0
      const matching = requestedFamily ? validEntries.filter((e) => e.family === requestedFamily) : validEntries
      if (matching.length === 0) {
        cb(new Error('No validated public IP address matches requested address family'), '', 4)
        return
      }
      if (opts.all) {
        ;(cb as unknown as (err: null, addrs: Array<{ address: string; family: 4 | 6 }>) => void)(null, matching)
        return
      }
      cb(null, matching[0].address, matching[0].family)
    },
  })
}

/**
 * Policy for newly selected browser-rendered avatars, not for server fetching.
 * DNS isn't resolved here: a browser may resolve a host differently or follow a
 * redirect. Server-side consumers must instead use pinned outbound validation.
 * Existing stored URLs are not changed by this function or migrated implicitly.
 */
export async function isAllowedNewAvatarUrl(raw: string | null | undefined): Promise<boolean> {
  if (raw === null || raw === undefined || raw === '') return true
  if (/^\/api\/files\/[A-Za-z0-9_-]{1,128}$/.test(raw)) return true
  if (raw.length > 500 || raw !== raw.trim()) return false
  return (await validateExternalUrl(raw, { requireHttps: true, resolveDns: false })).ok
}
