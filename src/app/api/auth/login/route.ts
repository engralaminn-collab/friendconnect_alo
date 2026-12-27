import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { verifyPassword, needsRehash, hashPassword, clientIp, validatePassword } from '@/lib/auth'
import { createSession, setSessionCookie } from '@/lib/session'
import {
  isTwoFactorLocked,
  recordTwoFactorFailure,
  clearTwoFactorAttempts,
  verifySecondFactor,
} from '@/lib/two-factor'
import { audit } from '@/lib/audit'
import { errorJson, json } from '@/lib/serialize'
import { rateLimit, getCache } from '@/lib/cache'
import { scopedIpLimit, perIdentifierKey } from '@/lib/ip-rate-budget'
import { handleRouteError } from '@/lib/api-errors'

const MAX_IDENT_FAILURES = 10
const IDENT_FAILURE_WINDOW_SECONDS = 15 * 60

export async function POST(req: NextRequest) {
  try {
    const ip = clientIp(req) || 'unknown'
    // Untrusted-proxy mode shares one ceiling across all clients; raise it so it
    // cannot be used to lock out every user. Per-account limiting happens below.
    const ipBudget = scopedIpLimit(ip, 10, 60)
    const rl = await rateLimit(`login:${ipBudget.bucket}`, ipBudget.limit, ipBudget.windowSeconds)
    if (!rl.allowed) return errorJson('Too many login attempts. Try again in a minute.', 429)

    const body = await req.json()
    const { login, identifier, email, username, phone, password, totp } = body as Record<string, string>
    const userInput = String(login || identifier || email || username || phone || '').trim().toLowerCase()

    if (!userInput || !password) {
      return errorJson('Username/email and password are required', 400)
    }

    // Per-account credential-stuffing limit, independent of source IP: 10 failed
    // attempts per 15 minutes per account identifier. The identifier itself is
    // never written to the bucket key (SHA-256 prefix only). Checked without
    // incrementing so that a benign 10th attempt is not what blocks the owner;
    // the counter is incremented only on failure and cleared on success.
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
      await audit({ action: 'login_failed', ip, meta: { identifier: userInput } })
      return errorJson('Invalid username/email or password', 401)
    }

    if (user.twoFactorEnabled) {
      if (!totp) {
        // The password was valid; the second factor is still missing. This is
        // the challenge step, not an error, so the client can show the code
        // field without implying the credentials were wrong.
        return json({
          requires2fa: true,
          twoFactorEnabled: true,
          message: 'Two-factor authentication required',
        }, 200)
      }

      if (await isTwoFactorLocked(user.id)) {
        await audit({ userId: user.id, action: 'login_2fa_locked', ip })
        return errorJson('Too many incorrect codes. Try again in 15 minutes.', 429)
      }

      const second = await verifySecondFactor(user, String(totp))
      if (!second.ok) {
        await recordTwoFactorFailure(user.id)
        await audit({ userId: user.id, action: 'login_2fa_failed', ip })
        return errorJson('Invalid authenticator or backup code', 401)
      }
      if (second.method === 'backup') {
        await audit({ userId: user.id, action: 'login_2fa_backup_code_used', ip })
      }
      await clearTwoFactorAttempts(user.id)
    }

    if (needsRehash(user.passwordHash)) {
      const pwErr = validatePassword(password)
      if (pwErr.valid) {
        await db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(password) } })
      }
    }

    const userAgent = req.headers.get('user-agent') || undefined
    if (identKey) await getCache().del(identKey)
    const token = await createSession(user.id, { userAgent, ip })
    await setSessionCookie(token)
    await audit({ userId: user.id, action: 'login', ip, userAgent })

    return json({
      success: true,
      message: 'Logged in',
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role,
      },
    })
  } catch (error) {
    return handleRouteError(error, 'POST /api/auth/login')
  }
}
