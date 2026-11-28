/**
 * One-time codes for password reset and e-mail verification.
 *
 * Design:
 *   `User.otpCode` stores a scrypt hash of the code (same KDF as passwords), and
 *   the code is never returned in a response. Purpose-bound hashes encode the
 *   domain (`password_reset` vs `email_verify`) into both the stored tag and
 *   the scrypt input so a code minted for e-mail verification can never be
 *   redeemed for password reset (or vice versa). Verification is constant-time,
 *   capped at MAX_ATTEMPTS, single-use, and cleared on success.
 */

import { randomBytes, randomInt, timingSafeEqual, scrypt, createHash } from 'crypto'
import { promisify } from 'util'

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>

export type OtpPurpose = 'password_reset' | 'email_verify'

/** How long a code stays valid. */
export const OTP_TTL_MS = 10 * 60 * 1000
/** How long the token issued after a correct code stays valid. */
export const RESET_TOKEN_TTL_MS = 15 * 60 * 1000
/** Wrong guesses allowed before the code is destroyed. */
export const MAX_ATTEMPTS = 5
/** Minimum seconds between two sends to the same account. */
export const RESEND_COOLDOWN_SECONDS = 60

/** A uniformly distributed 6-digit numeric code using crypto.randomInt. */
export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/**
 * Hash a code for storage.
 * - Purpose-bound format: `scrypt$<purpose>$<saltHex>$<hashHex>` (preferred)
 * - Legacy un-scoped format: `scrypt$<saltHex>$<hashHex>`
 */
export async function hashCode(code: string, purpose?: OtpPurpose): Promise<string> {
  const salt = randomBytes(16)
  const material = purpose ? `${purpose}:${code}` : code
  const derived = await scryptAsync(material, salt, 64)
  if (purpose) {
    return `scrypt$${purpose}$${salt.toString('hex')}$${derived.toString('hex')}`
  }
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`
}

/**
 * Constant-time comparison with the stored hash.
 * When `stored` carries a purpose tag, `expectedPurpose` MUST match it.
 */
export async function verifyHash(
  code: string,
  stored: string | null | undefined,
  expectedPurpose?: OtpPurpose,
): Promise<boolean> {
  if (!stored) return false
  const parts = stored.split('$')
  if (parts[0] !== 'scrypt') return false

  let material = code
  let saltHex: string
  let hashHex: string

  if (parts.length === 4) {
    const storedPurpose = parts[1]
    if (!expectedPurpose || storedPurpose !== expectedPurpose) return false
    material = `${storedPurpose}:${code}`
    saltHex = parts[2]
    hashHex = parts[3]
  } else if (parts.length === 3) {
    saltHex = parts[1]
    hashHex = parts[2]
  } else {
    return false
  }

  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(saltHex, 'hex')
    expected = Buffer.from(hashHex, 'hex')
  } catch {
    return false
  }
  if (!salt.length || !expected.length) return false
  const derived = await scryptAsync(material, salt, expected.length)
  if (derived.length !== expected.length) return false
  return timingSafeEqual(derived, expected)
}

/**
 * Opaque reset credential. 32 random bytes, returned to the client once and
 * stored only as a SHA-256 digest.
 */
export function generateResetToken(): { token: string; digest: string } {
  const token = randomBytes(32).toString('base64url')
  return { token, digest: digestToken(token) }
}

export function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Compare two digests without leaking length/prefix information. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  if (left.length !== right.length || !left.length) return false
  return timingSafeEqual(left, right)
}

/** Uniform 6-digit code for TOTP-independent flows; same generator. */
export const generateNumericCode = generateOtp

/** Backup codes for 2FA recovery: 10 × 10 alphanumeric characters, unambiguous. */
export function generateBackupCodes(count = 10): string[] {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ' // no 0/O/1/I
  const codes = new Set<string>()
  while (codes.size < count) {
    let code = ''
    for (let i = 0; i < 10; i += 1) {
      if (i === 5) code += '-'
      code += alphabet[randomInt(0, alphabet.length)]
    }
    codes.add(code)
  }
  return Array.from(codes)
}

export function normalizeBackupCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

export function digestBackupCode(code: string): string {
  return createHash('sha256').update(normalizeBackupCode(code)).digest('hex')
}
