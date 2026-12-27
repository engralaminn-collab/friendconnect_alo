/**
 * 2FA helpers shared by setup / verify / login / disable / recovery.
 *
 * Includes:
 *  - local otpauth:// setup (never sends TOTP secret to third-party QR services),
 *  - atomic single-use backup-code consumption via conditional UPDATE,
 *  - replay-proof single-use TOTP window claiming,
 *  - time-bounded 2FA lockout (15-minute cooldown) with automatic expiry and
 *    explicit reset on successful verification or password reset so accounts
 *    can never be permanently locked out.
 */

import { randomBytes } from 'crypto'
import { db } from '@/lib/db'
import { matchTotpCounter } from '@/lib/totp'
import { getCache, rateLimit } from '@/lib/cache'
import { generateBackupCodes, digestBackupCode, normalizeBackupCode } from '@/lib/one-time-code'

/** Number of backup codes issued at enrolment. */
export const BACKUP_CODE_COUNT = 10
/** Failed 2FA login challenges allowed per lockout window. */
export const MAX_TOTP_ATTEMPTS = 5
/** Cooldown duration (seconds) after hitting MAX_TOTP_ATTEMPTS. */
export const TWO_FACTOR_LOCKOUT_SECONDS = 15 * 60

export { generateBackupCodes, digestBackupCode, normalizeBackupCode }

function twoFactorAttemptKey(userId: string): string {
  return `2fa-attempts:${userId}`
}

/**
 * True when the user has exhausted their 2FA attempts within the current
 * time-bounded cooldown window. Once the window expires, lockout lifts
 * automatically (never permanent).
 */
export async function isTwoFactorLocked(userId: string): Promise<boolean> {
  const attempts = (await getCache().get<number>(twoFactorAttemptKey(userId))) ?? 0
  return attempts >= MAX_TOTP_ATTEMPTS
}

/** Record a failed 2FA attempt in the time-bounded lockout window and mirror to DB. */
export async function recordTwoFactorFailure(
  userId: string,
  windowSeconds: number = TWO_FACTOR_LOCKOUT_SECONDS,
): Promise<{ attempts: number; locked: boolean }> {
  const attempts = await getCache().incr(twoFactorAttemptKey(userId), windowSeconds)
  try {
    await db.user.update({
      where: { id: userId },
      data: { twoFactorAttempts: attempts },
    })
  } catch {
    // Cache counter is authoritative for the time-bounded lockout window
  }
  return { attempts, locked: attempts >= MAX_TOTP_ATTEMPTS }
}

/** Reset 2FA failure counter on successful verification or password reset recovery. */
export async function clearTwoFactorAttempts(userId: string): Promise<void> {
  await getCache().del(twoFactorAttemptKey(userId))
  try {
    await db.user.update({
      where: { id: userId },
      data: { twoFactorAttempts: 0 },
    })
  } catch {
    // Best-effort DB mirror reset
  }
}

/** Serialise freshly generated codes to the storage format. */
export function serializeBackupCodes(codes: string[]): string {
  return codes.map(digestBackupCode).join('\n')
}

export function parseStoredCodes(stored: string | null | undefined): string[] {
  if (!stored) return []
  return stored
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * Check a backup code and, on success, persist the removal of that code using
 * an atomic compare-and-swap UPDATE.
 */
export async function consumeBackupCode(userId: string, stored: string | null, code: string): Promise<boolean> {
  const digest = digestBackupCode(code)
  const codes = parseStoredCodes(stored)
  if (!codes.includes(digest)) return false

  const remaining = codes.filter((entry) => entry !== digest)
  const updated = await db.user.updateMany({
    where: { id: userId, twoFactorBackup: stored },
    data: {
      twoFactorBackup: remaining.length ? remaining.join('\n') : null,
      twoFactorBackupUsed: { increment: 1 },
    },
  })

  if (!updated || updated.count === 0) {
    return false
  }
  return true
}

/** Accept a TOTP code once per time step. */
export async function verifyTotpOnce(userId: string, code: string, secret: string): Promise<boolean> {
  const counter = matchTotpCounter(code, secret, 1)
  if (counter === null) return false
  const claim = await rateLimit(`totp-used:${userId}:${counter}`, 1, 150)
  return claim.allowed
}

/**
 * Verify the second factor: a current TOTP code or an unused backup code.
 *
 * Only a *confirmed* secret is trusted. `twoFactorSecret` is the pending slot
 * written by /api/2fa/setup and is never accepted at login: trusting it would
 * let an unconfirmed enrolment satisfy the second factor. Accounts enabled
 * before the confirmed column existed are migrated (db-migrations v5), and
 * /api/2fa/verify writes the confirmed secret at the moment 2FA is enabled.
 */
export async function verifySecondFactor(
  user: { id: string; twoFactorConfirmedSecret?: string | null; twoFactorSecret?: string | null; twoFactorBackup?: string | null },
  code: string,
): Promise<{ ok: boolean; method: 'totp' | 'backup' | 'none' }> {
  const trimmed = String(code ?? '').trim()
  if (!trimmed) return { ok: false, method: 'none' }

  const secret = user.twoFactorConfirmedSecret
  if (secret && /^\d{6}$/.test(trimmed) && (await verifyTotpOnce(user.id, trimmed, secret))) {
    return { ok: true, method: 'totp' }
  }

  if (await consumeBackupCode(user.id, user.twoFactorBackup ?? null, trimmed)) {
    return { ok: true, method: 'backup' }
  }

  return { ok: false, method: 'none' }
}

/** Cryptographically random id for the code list, kept for clients that index. */
export function newBackupCodeId(): string {
  return randomBytes(8).toString('hex')
}
