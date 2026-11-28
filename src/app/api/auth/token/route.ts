import { db } from '@/lib/db'
import { getSessionUser, getCurrentSessionToken } from '@/lib/session'
import { errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { mintWsToken } from '@/lib/ws-token.cjs'

/**
 * GET /api/auth/token
 *
 * Returns a short-lived, HMAC-signed, session-bound WebSocket token (`fcws.*`)
 * instead of exposing the raw 30-day `fc_session` database token to browser JS.
 */
export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const rawSessionToken = await getCurrentSessionToken()
    if (!rawSessionToken) return errorJson('No active session', 401)

    const session = await db.session.findUnique({
      where: { token: rawSessionToken },
      select: { id: true, userId: true, expiresAt: true },
    })
    if (!session || session.userId !== me.id || new Date(session.expiresAt) <= new Date()) {
      return errorJson('No active session', 401)
    }

    const minted = mintWsToken({ userId: me.id, sessionId: session.id })
    return new Response(
      JSON.stringify({ token: minted.token, expiresAt: minted.expiresAt, expiresIn: minted.expiresIn }),
      {
        headers: {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        },
      },
    )
  } catch (error) {
    return handleRouteError(error, '/api/auth/token')
  }
}
