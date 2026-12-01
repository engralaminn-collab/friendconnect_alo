'use strict'

/**
 * Session credential handling shared by the Next.js app (TypeScript) and the
 * realtime server (CommonJS).
 *
 * `Session.token` / `Session.sessionToken` store the SHA-256 digest of the
 * bearer credential, never the credential itself. Before this change the raw
 * 30-day `fc_session` token was written verbatim, so anyone who could read the
 * database could impersonate every live session. The digest is not reversible,
 * keeps both columns' NOT NULL/UNIQUE constraints, and needs no schema change.
 *
 * Compatibility: databases created before this change hold raw hex tokens.
 * `findSessionByToken` therefore looks up the digest first and falls back to a
 * raw match, then lazily rewrites the row to the digest in place (idempotent,
 * safe to race). The raw credential is never re-queried afterwards.
 *
 * Callers must always pass the *presented* credential to `findSessionByToken` —
 * never a value read back out of the database.
 */

const { createHash } = require('crypto')

const SESSION_TOKEN_PATTERN = /^[a-f0-9]{64}$/i

function digestSessionToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex')
}

async function querySession(prisma, where, { includeUser = false, select = null } = {}) {
  if (select) return prisma.session.findUnique({ where, select })
  if (includeUser) {
    return prisma.session.findUnique({ where, include: { user: { include: { profile: true } } } })
  }
  return prisma.session.findUnique({ where })
}

/**
 * Find the session row for a presented credential. Returns null when unknown,
 * not 64-hex, or expired rows are filtered by the caller.
 */
async function findSessionByToken(prisma, token, options = {}) {
  if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) return null
  const digest = digestSessionToken(token)

  const hit = await querySession(prisma, { token: digest }, options)
  if (hit) return hit

  // Legacy plaintext row? Migrate it to the digest in place, then return the
  // migrated row (or the row as it was if the rewrite failed — the caller only
  // needs id/userId/expiresAt, which are unchanged by the rewrite).
  const legacy = await querySession(prisma, { token }, options)
  if (!legacy) return null
  let migrated = null
  try {
    // Best-effort in-place upgrade: stores the digest, never the credential.
    migrated = await prisma.session
      .update({ where: { id: legacy.id }, data: { token: digest, sessionToken: digest } })
      .then(() => querySession(prisma, { token: digest }, options))
      .catch(() => null)
  } catch {
    // A read-only or partially-implemented Session writer must not lock the user out.
    migrated = null
  }
  return migrated || legacy
}

module.exports = { findSessionByToken, digestSessionToken, SESSION_TOKEN_PATTERN }
