import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { audit } from '@/lib/audit'
import { json } from '@/lib/serialize'
import { handleRouteError, RouteError, conflict, invalid } from '@/lib/api-errors'

/**
 * POST /api/2fa/cancel
 *
 * Abandon an in-progress enrolment. Only the *unconfirmed* pending secret is
 * cleared — an enabled configuration is left untouched — so cancelling can
 * never restrict access: login only ever requires a second factor when
 * `twoFactorEnabled` is true, and that flag is set exclusively by
 * /api/2fa/verify.
 */
export async function POST() {
  try {
    const me = await getSessionUser()
    if (!me) throw new RouteError('UNAUTHORIZED')

    const user = await db.user.findUnique({ where: { id: me.id } })
    if (!user) throw new RouteError('NOT_FOUND', 'User not found.')
    if (user.twoFactorEnabled) {
      throw conflict('Two-factor authentication is already enabled.')
    }
    if (!user.twoFactorSecret) {
      throw invalid('No setup in progress.')
    }

    await db.user.update({
      where: { id: me.id },
      data: { twoFactorSecret: null, twoFactorAttempts: 0 },
    })
    await audit({ userId: me.id, action: '2fa_setup_cancelled' })
    return json({ ok: true, cancelled: true })
  } catch (error) {
    return handleRouteError(error, 'POST /api/2fa/cancel')
  }
}
