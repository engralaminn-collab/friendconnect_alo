import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { verifyPassword, clientIp } from '@/lib/auth'
import { json, errorJson } from '@/lib/serialize'
import { rateLimit, getCache } from '@/lib/cache'
import { scopedIpLimit, perIdentifierKey } from '@/lib/ip-rate-budget'
import { handleRouteError } from '@/lib/api-errors'
import { parseStoredCodes } from '@/lib/two-factor'
import { audit } from '@/lib/audit'

/**
 * POST /api/auth/login/challenge
 *
 * First step of the optional-2FA sign-in flow. It validates the identifier and
 * password *only* — it never creates a session, never sets a cookie and never
 * verifies a second factor — and reports whether this account has voluntarily
 * enabled 2FA.
 *
 * The login screen calls this before showing any second-factor field, so the
 * challenge appears only after the password is known to be correct and only
 * for accounts that opted in. When `requires2fa` is false the client completes
 * the sign-in with the password alone; when it is true the client prompts for
 * a TOTP/backup code and submits the full credential set.
 *
 * Failure responses are intentionally identical for an unknown account and a
 * wrong password, and never reveal whether 2FA is enabled for an account whose
 * password was not proven.
 */

const MAX_IDENT_FAILURES = 10
const IDENT_FAILURE_WINDOW_SECONDS = 15 * 60

export async function POST(req: NextRequest) {
  try {
    const ip = clientIp(req) || 'unknown'
    // Same raised shared ceiling as the real login route: one abusive client
    // must not be able to lock out every account.
    const ipBudget = scopedIpLimit(ip, 10, 60)
    const rl = await rateLimit(`login-challenge:${ipBudget.bucket}`, ipBudget.limit, ipBudget.windowSeconds)
    if (!rl.allowed) {
      return errorJson('Too many sign-in attempts. Try again in a minute.', 429)
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return errorJson('Username/email and password are required', 400)
    }
    const { login, identifier, email, username, phone, password } = body as Record<string, string>
    const userInput = String(login || identifier || email || username || phone || '').trim().toLowerCase()
    if (!userInput || !password) {
      return errorJson('Username/email and password are required', 400)
    }

    const identKey = perIdentifierKey('login:ident', userInput)
    if (identKey) {
      const identAttempts = (await getCache().get<number>(identKey)) ?? 0
      if (identAttempts >= MAX_IDENT_FAILURES) {
        return errorJson('Too many attempts for this account. Try again in 15 minutes.', 429)
      }
    }

    const user = await db.user.findFirst({
      where: { OR: [{ username: userInput }, { email: userInput }] },
    })

    const passwordOk = user?.passwordHash ? await verifyPassword(password, user.passwordHash) : false
    if (!user || !user.passwordHash || !passwordOk) {
      if (identKey) await getCache().incr(identKey, IDENT_FAILURE_WINDOW_SECONDS)
      await audit({ action: 'login_failed', ip, meta: { identifier: userInput, stage: 'challenge' } })
      return errorJson('Invalid email/username or password', 401)
    }

    // A pending (`twoFactorSecret`) enrolment is not a second factor yet; only
    // the confirmed secret and issued backup codes are. This mirrors what the
    // login challenge will actually accept.
    const hasSecondFactor = Boolean(user.twoFactorConfirmedSecret) ||
      parseStoredCodes(user.twoFactorBackup).length > 0
    const requires2fa = Boolean(user.twoFactorEnabled)

    return json({
      requires2fa,
      twoFactorEnabled: requires2fa,
      twoFactorConfigured: requires2fa ? hasSecondFactor : false,
      message: requires2fa
        ? 'Two-factor authentication required'
        : 'Credentials valid',
    }, 200)
  } catch (error) {
    return handleRouteError(error, 'POST /api/auth/login/challenge')
  }
}
