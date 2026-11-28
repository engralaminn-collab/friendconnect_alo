import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { validateExternalUrl } from '@/lib/url-safety'

// POST /api/push/subscribe — store a push subscription for the current user
export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = await req.json().catch(() => null)
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : ''
    const p256dh = typeof body?.keys?.p256dh === 'string' ? body.keys.p256dh.trim() : ''
    const auth = typeof body?.keys?.auth === 'string' ? body.keys.auth.trim() : ''
    if (!endpoint || !p256dh || !auth || p256dh.length > 512 || auth.length > 512) {
      return errorJson('Invalid subscription', 400)
    }

    // SSRF defense: require HTTPS, reject localhost/private/reserved IPs & internal DNS targets.
    const urlCheck = await validateExternalUrl(endpoint, { requireHttps: true, resolveDns: true })
    if (!urlCheck.ok) {
      return errorJson(`Invalid push endpoint: ${urlCheck.reason}`, 400)
    }
    const safeEndpoint = urlCheck.url.toString()

    // Prevent cross-user endpoint hijacking: an endpoint registered to another
    // account cannot be reassigned to the caller.
    const existingAny = await db.pushSubscription.findFirst({
      where: { endpoint: safeEndpoint },
      select: { id: true, userId: true },
    })
    if (existingAny && existingAny.userId !== me.id) {
      return errorJson('Push endpoint belongs to another account', 403)
    }

    const userAgent = (req.headers.get('user-agent') || '').slice(0, 300) || null
    if (existingAny) {
      await db.pushSubscription.update({
        where: { id: existingAny.id },
        data: { p256dh, auth, userAgent, updatedAt: new Date() },
      })
    } else {
      await db.pushSubscription.create({
        data: { userId: me.id, endpoint: safeEndpoint, p256dh, auth, userAgent },
      })
    }
    return json({ ok: true })
  } catch (error) {
    return handleRouteError(error, '/api/push/subscribe')
  }
}
