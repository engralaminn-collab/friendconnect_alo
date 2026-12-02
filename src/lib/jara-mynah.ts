/**
 * Jara ⇄ Mynah realtime-avatar adapter (configuration + server-side plumbing).
 *
 * WHAT MYNAH IS
 * Mynah (<https://github.com/honwee/mynah>, Apache-2.0) is a standalone Go
 * "realtime core" plus Python GPU workers. It is NOT an npm library and NOT an
 * HTTP job renderer: the browser opens a WebRTC peer connection to
 * `POST {endpoint}/channel/offer`, receives the avatar's audio+video, and can
 * send its own microphone upstream in the same first offer. A data channel
 * named `chat` carries subtitles, user transcripts, state events and tool calls.
 *
 * WHY THIS MODULE EXISTS
 * FriendConnect already owns the application layer (governed Jara call sessions,
 * consent, STT/LLM/TTS, LiveKit publishing, the Three.js fallback avatar). What
 * Mynah adds is a *transported, photoreal* avatar with server-side lip-sync. So
 * the integration is an OPTIONAL PROVIDER, not an embedded server:
 *
 *   JARA_AVATAR_PROVIDER=local  → existing behaviour, byte-for-byte (default)
 *   JARA_AVATAR_PROVIDER=mynah  → Mynah video (+voice) with the local avatar as
 *                                 the honest fallback if Mynah is unreachable
 *
 * AUDIO OWNERSHIP (the duplicate-speech trap)
 * Mynah speaks on its own RTP audio track. If Jara also plays its own TTS the
 * user hears both. `JARA_MYNAH_AUDIO=jara` (default) therefore mutes Mynah's
 * audio and keeps Jara's governed voice in charge; Mynah is used for the
 * picture. `JARA_MYNAH_AUDIO=mynah` hands speech to Mynah and Jara's TTS is
 * skipped. Both directions are explicit — nothing is guessed at runtime.
 *
 * SERVER ONLY. The browser never receives `JARA_MYNAH_TOKEN` or the HMAC
 * secret; it receives a short-lived ticket from
 * `/api/jara/mynah/session` instead.
 */

import crypto from 'node:crypto'

export type JaraAvatarProvider = 'local' | 'mynah'
export type JaraMynahAudioMode = 'jara' | 'mynah'

export interface JaraMynahConfig {
  provider: JaraAvatarProvider
  /** Public base URL of `cored` (the WebRTC signaling server). */
  endpoint: string
  /** Mynah channel slug, or '' to use the channel-less `/offer` route. */
  slug: string
  /** Channel access token. Server-only; never serialised to the browser. */
  token: string
  /** When set, the browser may ask this app to broker a short-lived ticket. */
  tokenSecret: string
  audio: JaraMynahAudioMode
  /** Request the visitor's microphone inside Mynah's first offer. */
  allowVisitorMic: boolean
  chroma: {
    keyColor: string
    similarity: number
    smoothness: number
    spill: number
  }
  /** Optional replacement background composited into the keyed frame. */
  backgroundUrl: string | null
  /** Optional server-side capability the avatar may call back (ticket-gated). */
  actionEndpoint: string | null
}

export interface JaraMynahPublicConfig {
  /** True only when the owner selected Mynah AND the minimum config exists. */
  enabled: boolean
  provider: JaraAvatarProvider
  endpoint: string
  slug: string
  /** Whether a shared channel token exists (its value is never exposed). */
  hasToken: boolean
  /** True when the browser should fetch a ticket instead of using a shared token. */
  useSessionTicket: boolean
  audio: JaraMynahAudioMode
  allowVisitorMic: boolean
  chroma: JaraMynahConfig['chroma']
  backgroundUrl: string | null
  /** Set when `enabled` is false so the UI can say exactly why. */
  reason: string | null
}

export const MYNAH_TICKET_TTL_SECONDS = 120
export const MYNAH_DEFAULT_KEY_COLOR = '#00b140'

/** Clamp a numeric env value into a sane band. Non-numbers fall back. */
function numberIn(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = (raw || '').trim()
  // Number('') is 0, which would silently clamp to `min` instead of using the
  // documented default. Empty/whitespace means "unset".
  if (!text) return fallback
  const n = Number(text)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function bool(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw || '').trim().toLowerCase()
  if (!v) return fallback
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

function normalizeKeyColor(raw: string | undefined): string {
  const v = (raw || '').trim()
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : MYNAH_DEFAULT_KEY_COLOR
}

/**
 * Mynah's signaling server is reached directly from the browser, so the
 * endpoint must be a browser-reachable http(s) origin. We deliberately do NOT
 * run the full SSRF validator here: it rejects loopback/RFC1918, which is
 * exactly how a sidecar is deployed on a private network. The endpoint is an
 * operator-controlled env value (never user input), and the browser — not the
 * server — makes the request, so server-side SSRF is not the threat model.
 * What we do reject is anything that isn't a plain http(s) origin.
 */
export function normalizeMynahEndpoint(raw: string | undefined): { endpoint: string; reason: string | null } {
  const value = (raw || '').trim().replace(/\/+$/, '')
  if (!value) return { endpoint: '', reason: 'JARA_MYNAH_ENDPOINT is not set' }
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { endpoint: '', reason: 'JARA_MYNAH_ENDPOINT must be an http(s) URL' }
    }
    if (parsed.username || parsed.password) {
      return { endpoint: '', reason: 'JARA_MYNAH_ENDPOINT must not embed credentials' }
    }
    return { endpoint: parsed.origin, reason: null }
  } catch {
    return { endpoint: '', reason: 'JARA_MYNAH_ENDPOINT is not a valid URL' }
  }
}

export function getJaraMynahConfig(): JaraMynahConfig {
  const provider: JaraAvatarProvider =
    (process.env.JARA_AVATAR_PROVIDER || '').trim().toLowerCase() === 'mynah' ? 'mynah' : 'local'
  const { endpoint } = normalizeMynahEndpoint(process.env.JARA_MYNAH_ENDPOINT)
  const audio: JaraMynahAudioMode =
    (process.env.JARA_MYNAH_AUDIO || '').trim().toLowerCase() === 'mynah' ? 'mynah' : 'jara'

  return {
    provider,
    endpoint,
    slug: (process.env.JARA_MYNAH_CHANNEL || '').trim().toLowerCase(),
    token: (process.env.JARA_MYNAH_TOKEN || '').trim(),
    tokenSecret: (process.env.JARA_MYNAH_TOKEN_SECRET || '').trim(),
    audio,
    allowVisitorMic: bool(process.env.JARA_MYNAH_ALLOW_VISITOR_MIC, false),
    chroma: {
      keyColor: normalizeKeyColor(process.env.JARA_MYNAH_CHROMA_KEY),
      similarity: numberIn(process.env.JARA_MYNAH_CHROMA_SIMILARITY, 0.1, 0.01, 0.9),
      smoothness: numberIn(process.env.JARA_MYNAH_CHROMA_SMOOTHNESS, 0.08, 0.001, 0.5),
      spill: numberIn(process.env.JARA_MYNAH_CHROMA_SPILL, 1, 0, 1),
    },
    backgroundUrl: (process.env.JARA_MYNAH_BACKGROUND_URL || '').trim() || null,
    actionEndpoint: (process.env.JARA_MYNAH_ACTION_URL || '').trim() || null,
  }
}

/**
 * Browser-safe projection. Contains no token and no secret — only whether they
 * exist, so the client can pick "which credential do I present?" without ever
 * seeing the server's copy.
 */
export function getJaraMynahPublicConfig(cfg: JaraMynahConfig = getJaraMynahConfig()): JaraMynahPublicConfig {
  const base: JaraMynahPublicConfig = {
    enabled: false,
    provider: cfg.provider,
    endpoint: cfg.endpoint,
    slug: cfg.slug,
    hasToken: Boolean(cfg.token),
    useSessionTicket: Boolean(cfg.tokenSecret),
    audio: cfg.audio,
    allowVisitorMic: cfg.allowVisitorMic,
    chroma: cfg.chroma,
    backgroundUrl: cfg.backgroundUrl,
    reason: null,
  }

  if (cfg.provider !== 'mynah') {
    return { ...base, reason: 'Jara is configured to use the built-in 3D avatar (JARA_AVATAR_PROVIDER=local)' }
  }
  const { reason } = normalizeMynahEndpoint(cfg.endpoint)
  if (reason) return { ...base, reason }
  if (!cfg.slug && !cfg.tokenSecret) {
    // Channel-less `/offer` has no token check upstream, so a public deployment
    // would let anyone consume the GPU. Refuse unless we can gate it ourselves.
    return {
      ...base,
      reason: 'JARA_MYNAH_CHANNEL is not set; the channel-less /offer route has no access control, so it is refused',
    }
  }
  if (!cfg.token && !cfg.tokenSecret) {
    return { ...base, reason: 'Set JARA_MYNAH_TOKEN or JARA_MYNAH_TOKEN_SECRET so the channel is not open to the public' }
  }
  return { ...base, enabled: true }
}

// === Short-lived session tickets ===========================================
//
// The browser must present *something* to `/channel/offer`. Mynah channel
// tokens are long-lived and shared, so embedding one in a page means every
// visitor can extract it. When JARA_MYNAH_TOKEN_SECRET is configured we mint a
// per-user, per-minute ticket instead and keep the real token on the server
// (the operator is expected to configure cored with a matching check — see
// docs/JARA_MYNAH_INTEGRATION.md §5).

function ticketKey(): string {
  return (process.env.JARA_MYNAH_TOKEN_SECRET || '').trim() || (process.env.NEXTAUTH_SECRET || '').trim()
}

function sign(payload: string, key: string): string {
  return crypto.createHmac('sha256', key).update(payload, 'utf8').digest('base64url')
}

export interface JaraMynahTicket {
  ticket: string
  expiresAt: number
}

export function mintJaraMynahTicket(userId: string, ttlSeconds = MYNAH_TICKET_TTL_SECONDS): JaraMynahTicket | null {
  const key = ticketKey()
  if (!key || !userId) return null
  const expiresAt = Math.floor(Date.now() / 1000) + Math.max(30, Math.min(600, ttlSeconds))
  const payload = `${userId}.${expiresAt}`
  const body = Buffer.from(payload, 'utf8').toString('base64url')
  return { ticket: `${body}.${sign(payload, key)}`, expiresAt: expiresAt * 1000 }
}

export function verifyJaraMynahTicket(ticket: unknown, expectedUserId: string): boolean {
  const key = ticketKey()
  if (!key || typeof ticket !== 'string' || !expectedUserId) return false
  const parts = ticket.split('.')
  if (parts.length !== 2) return false
  let payload: string
  try {
    payload = Buffer.from(parts[0], 'base64url').toString('utf8')
  } catch {
    return false
  }
  const [userId, expRaw] = payload.split('.')
  if (userId !== expectedUserId) return false
  const exp = Number(expRaw)
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false
  const expected = Buffer.from(sign(payload, key), 'utf8')
  const given = Buffer.from(parts[1], 'utf8')
  if (expected.length !== given.length) return false
  return crypto.timingSafeEqual(expected, given)
}

// === Capability (honest, non-faking) ======================================

export interface JaraMynahCapability {
  provider: JaraAvatarProvider
  configured: boolean
  audio: JaraMynahAudioMode
  /** The browser will play Mynah's own TTS track. */
  mynahOwnsSpeech: boolean
  /** Jara must skip its TTS while Mynah is attached. */
  jaraTtsSuppressed: boolean
  chroma: JaraMynahConfig['chroma']
  backgroundUrl: string | null
  allowVisitorMic: boolean
  label: string
  reason: string | null
}

export function getJaraMynahCapability(cfg: JaraMynahConfig = getJaraMynahConfig()): JaraMynahCapability {
  const pub = getJaraMynahPublicConfig(cfg)
  if (pub.enabled) {
    const mynahOwnsSpeech = cfg.audio === 'mynah'
    return {
      provider: 'mynah',
      configured: true,
      audio: cfg.audio,
      mynahOwnsSpeech,
      jaraTtsSuppressed: mynahOwnsSpeech,
      chroma: cfg.chroma,
      backgroundUrl: cfg.backgroundUrl,
      allowVisitorMic: cfg.allowVisitorMic,
      label: mynahOwnsSpeech
        ? 'Mynah realtime avatar (photoreal video + Mynah voice)'
        : 'Mynah realtime avatar (photoreal video, Jara voice)',
      reason: null,
    }
  }
  return {
    provider: cfg.provider,
    configured: false,
    audio: cfg.audio,
    mynahOwnsSpeech: false,
    jaraTtsSuppressed: false,
    chroma: cfg.chroma,
    backgroundUrl: cfg.backgroundUrl,
    allowVisitorMic: cfg.allowVisitorMic,
    label: 'Built-in 3D avatar renderer',
    reason: pub.reason,
  }
}

/**
 * Should the governed Jara voice path stay silent for this call?
 * True only when Mynah is actually enabled AND owns speech. A stale
 * `audio=mynah` setting with Mynah disabled must NOT silence Jara.
 */
export function shouldSuppressJaraTts(cfg: JaraMynahConfig = getJaraMynahConfig()): boolean {
  return getJaraMynahCapability(cfg).jaraTtsSuppressed
}

// === Session credential issuance ==========================================
//
// Kept as a pure function so the decision can be tested without an HTTP
// request context (the route itself is a thin auth + rate-limit wrapper).

export interface JaraMynahSessionGrant {
  status: number
  body: Record<string, unknown>
}

export function issueJaraMynahSessionGrant(
  userId: string,
  cfg: JaraMynahConfig = getJaraMynahConfig(),
): JaraMynahSessionGrant {
  const pub = getJaraMynahPublicConfig(cfg)
  if (!pub.enabled) {
    return { status: 503, body: { error: pub.reason || 'Mynah is not configured' } }
  }

  if (!cfg.tokenSecret) {
    // Shared-token channel: no credential is manufactured here. The browser
    // either already holds the deployment's public channel token or cannot
    // connect, and the response says which.
    return {
      status: 200,
      body: {
        ok: true,
        mode: 'public-token',
        endpoint: pub.endpoint,
        slug: pub.slug,
        ticket: null,
        expiresAt: null,
      },
    }
  }

  const minted = mintJaraMynahTicket(userId)
  if (!minted) {
    return { status: 503, body: { error: 'Ticket signing is unavailable' } }
  }
  return {
    status: 200,
    body: {
      ok: true,
      mode: 'ticket',
      endpoint: pub.endpoint,
      slug: pub.slug,
      ticket: minted.ticket,
      expiresAt: minted.expiresAt,
    },
  }
}
