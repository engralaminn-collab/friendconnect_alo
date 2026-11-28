import type https from 'node:https'
import { logger } from '@/lib/logger'
import { createPinnedHttpsAgent, validateExternalUrl } from '@/lib/url-safety'

type WebPush = {
  setVapidDetails: (subject: string, publicKey: string, privateKey: string) => void
  sendNotification: (
    sub: unknown,
    payload: string,
    options?: { timeout?: number; TTL?: number; agent?: https.Agent },
  ) => Promise<unknown>
}

let _webpush: WebPush | null = null

export function initWebPush(): WebPush | null {
  if (_webpush) return _webpush
  const publicKey = process.env.VAPID_PUBLIC_KEY
  const privateKey = process.env.VAPID_PRIVATE_KEY
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@friendconnect.app'
  if (!publicKey || !privateKey) {
    logger.warn('web-push not configured — VAPID keys missing. Run: ./scripts/generate-vapid.sh')
    return null
  }
  try {
    const webpush = require('web-push') as WebPush
    webpush.setVapidDetails(subject, publicKey, privateKey)
    _webpush = webpush
    logger.info('web-push configured', { subject })
    return webpush
  } catch (e: unknown) {
    const err = e as Error
    logger.error('web-push init failed', { error: err?.message })
    return null
  }
}

export function isPushConfigured(): boolean {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
}

export function getVapidPublicKey(): string {
  return process.env.VAPID_PUBLIC_KEY || ''
}

export async function sendPushNotification(
  subscription: { endpoint: string; p256dh: string; auth: string },
  payload: unknown
) {
  // Re-validate endpoint + DNS right before outbound delivery to guard against
  // DNS rebinding and any pre-existing unsafe subscription rows.
  const check = await validateExternalUrl(subscription?.endpoint, { requireHttps: true, resolveDns: true })
  if (!check.ok) {
    logger.warn('push send blocked unsafe endpoint', { reason: check.reason })
    return { ok: false, error: 'Unsafe push endpoint blocked', statusCode: 400 }
  }

  const webpush = initWebPush()
  if (!webpush) return { ok: false, error: 'web-push not configured' }

  let pinnedAgent: https.Agent | undefined
  try {
    pinnedAgent = createPinnedHttpsAgent(check.url.hostname, check.resolvedAddresses)
    await webpush.sendNotification(
      { endpoint: check.url.toString(), keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      JSON.stringify(payload),
      { timeout: 10_000, TTL: 60, agent: pinnedAgent },
    )
    return { ok: true }
  } catch (e: unknown) {
    const err = e as Error & { statusCode?: number }
    logger.error('push send failed', { error: err?.message, endpoint: subscription.endpoint.slice(0, 50) })
    return { ok: false, error: err?.message, statusCode: err?.statusCode }
  } finally {
    pinnedAgent?.destroy()
  }
}
