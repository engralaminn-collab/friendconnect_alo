import crypto from 'node:crypto'
import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { typedDb } from '@/lib/db-typed'
import { getCache, withDistributedLock } from '@/lib/cache'
import { errorJson, json } from '@/lib/serialize'
import {
  verifyHttpSmsWebhookAuth,
  verifyTelnyxWebhookSignature,
  verifyTwilioWebhookSignature,
} from '@/lib/jara-sms-signature'
import { getSmsCapability, isValidE164, normalizeSmsProvider, sendSmsViaProvider } from '@/lib/jara-sms'
import {
  isAgentSmsCommand,
  isAllowedSuperAdminPhone,
  runSuperAdminAgentCommand,
} from '@/lib/engineering-agent/sms-bridge'
import {
  isDeptSmsCommand,
  runSuperAdminDeptCommand,
} from '@/lib/secure-engineering/sms-commands'
import { redactSecrets } from '@/lib/engineering-agent/policy'

async function recordInboundSms(config: any, payload: {
  from: string
  to: string
  text: string
  providerMessageId: string | null
  provider: string
}) {
  // Duplicate webhook replay protection:
  // 1) When the provider supplies a providerMessageId (MessageSid / event id),
  //    deduplicate atomically across instances using a distributed lock + DB check.
  // 2) When a provider omits providerMessageId on a sensitive AGENT command,
  //    deduplicate identical (provider, from, text) bursts for 120s via cache SET NX.
  const dedupKey = payload.providerMessageId
    ? `sms-webhook-dedup:${payload.provider}:${payload.providerMessageId}`
    : isAgentSmsCommand(payload.text)
      ? `sms-webhook-burst:${payload.provider}:${crypto
          .createHash('sha256')
          .update(`${payload.from}|${payload.text.trim()}`)
          .digest('hex')
          .slice(0, 24)}`
      : null

  const runRecording = async () => {
    if (payload.providerMessageId) {
      const existing = await typedDb.jaraSmsMessage
        .findFirst({
          where: {
            direction: 'inbound',
            provider: payload.provider,
            providerMessageId: payload.providerMessageId,
          },
          select: { id: true },
        })
        .catch(() => null)
      if (existing) {
        return { optOut: false, agentHandled: false, duplicate: true }
      }
    }

    if (dedupKey) {
      const claimed = await getCache()
        .setNx(`claimed:${dedupKey}`, '1', payload.providerMessageId ? 86_400 : 120)
        .catch(() => true)
      if (!claimed) {
        return { optOut: false, agentHandled: false, duplicate: true }
      }
    }

    const normalized = payload.text.toUpperCase().trim()
    const optOutKeywords = (() => {
      try { return JSON.parse(config.optOutKeywords || '[]') } catch { return ['STOP', 'UNSUBSCRIBE', 'CANCEL'] }
    })()
    const isOptOut = optOutKeywords.map((k: string) => String(k).toUpperCase()).includes(normalized)

    const contact = await typedDb.jaraSmsContact.upsert({
      where: { phoneNumber: payload.from },
      update: isOptOut ? { consentStatus: 'opted_out', optedOutAt: new Date() } : {},
      create: {
        phoneNumber: payload.from,
        consentStatus: isOptOut ? 'opted_out' : 'unknown',
        optedOutAt: isOptOut ? new Date() : null,
      },
    }).catch(() => null)

    await typedDb.jaraSmsMessage.create({
      data: {
        contactId: contact?.id || null,
        direction: 'inbound',
        fromNumber: payload.from,
        toNumber: payload.to || null,
        body: payload.text.slice(0, 2000),
        status: 'received',
        provider: payload.provider,
        providerMessageId: payload.providerMessageId,
        requiresApproval: false,
        consentChecked: true,
        metadata: JSON.stringify({ optOut: isOptOut, webhookReceived: true }),
      },
    }).catch(() => {})

    // Super Admin SMS -> Coding Agent support bridge (fail-closed: requires BOTH
    // verified webhook signature above AND explicit JARA_SUPER_ADMIN_SMS_NUMBERS allowlist).
    let agentHandled = false
    const isDeptCmd = isDeptSmsCommand(payload.text)
    if (!isOptOut && (isDeptCmd || isAgentSmsCommand(payload.text))) {
      if (isAllowedSuperAdminPhone(payload.from)) {
        const superAdmin = await db.user
          .findFirst({
            where: { role: { in: ['superadmin', 'super_admin'] } },
            select: { id: true, role: true, username: true },
          })
          .catch(() => null)
        if (superAdmin) {
          const outcome = isDeptCmd
            ? await runSuperAdminDeptCommand(superAdmin, payload.text, 'sms_webhook', payload.from)
            : await runSuperAdminAgentCommand(superAdmin, payload.text, 'sms_webhook', payload.from)
          agentHandled = true
          const replyBody = redactSecrets(outcome.reply).slice(0, 1500)
          const provider = normalizeSmsProvider(config.provider)
          const cap = getSmsCapability(config)
          const fromSender = (config.senderId || payload.to || '').trim()
          let replyStatus = 'recorded'
          let replyProviderId: string | null = null
          if (config.outboundEnabled && cap.outboundReady && isValidE164(fromSender) && isValidE164(payload.from)) {
            const sent = await sendSmsViaProvider({
              provider,
              from: fromSender,
              to: payload.from,
              body: replyBody,
              webhookSecret: config.webhookSecret,
            }).catch(() => ({ status: 'failed', providerMessageId: null }))
            replyStatus = sent.status
            replyProviderId = sent.providerMessageId
          }
          await typedDb.jaraSmsMessage.create({
            data: {
              contactId: contact?.id || null,
              direction: 'outbound',
              fromNumber: fromSender || null,
              toNumber: payload.from,
              body: replyBody,
              status: replyStatus,
              provider,
              providerMessageId: replyProviderId,
              requiresApproval: false,
              consentChecked: true,
              createdBy: superAdmin.id,
              metadata: JSON.stringify({ codingAgentReply: true, deptReply: isDeptCmd, tool: ('tool' in outcome ? outcome.tool : null) || null, ok: outcome.ok }),
            },
          }).catch(() => {})
        } else {
          await typedDb.auditLog
            .create({
              data: {
                userId: null,
                action: 'eng_agent.sms_bridge.denied',
                entity: 'engineering_agent',
                entityId: payload.from.slice(0, 40),
                meta: JSON.stringify({ reason: 'no_superadmin_account', provider: payload.provider }),
              },
            })
            .catch(() => {})
        }
      } else {
        // Forged or non-allowlisted sender attempting AGENT command — always audit!
        await typedDb.auditLog
          .create({
            data: {
              userId: null,
              action: 'eng_agent.sms_bridge.denied',
              entity: 'engineering_agent',
              entityId: payload.from.slice(0, 40),
              meta: redactSecrets(
                JSON.stringify({
                  reason: 'sender_not_allowlisted',
                  provider: payload.provider,
                  from: payload.from.slice(0, 24),
                  providerMessageId: payload.providerMessageId,
                }),
              ).slice(0, 1000),
            },
          })
          .catch(() => {})
      }
    }

    return { optOut: isOptOut, agentHandled, duplicate: false }
  }

  if (dedupKey) {
    return withDistributedLock(`lock:${dedupKey}`, 15, runRecording, { waitMs: 4000, retryDelayMs: 25 })
  }
  return runRecording()
}

export async function POST(req: NextRequest) {
  const config = await typedDb.jaraSmsConfig.findFirst({ orderBy: { updatedAt: 'desc' } }).catch(() => null)
  if (!config || !config.enabled || !config.inboundEnabled) {
    return errorJson('Inbound SMS is not enabled.', 503)
  }

  const provider = String(config.provider || '').toLowerCase()

  if (provider === 'twilio') {
    const publicUrl = process.env.JARA_SMS_PUBLIC_WEBHOOK_URL || (process.env.JARA_SMS_WEBHOOK_BASE_URL ? `${process.env.JARA_SMS_WEBHOOK_BASE_URL.replace(/\/+$/, '')}/api/jara/sms/webhook` : '')
    const authToken = config.webhookSecret || process.env.TWILIO_AUTH_TOKEN || ''
    if (!authToken || !publicUrl) {
      return errorJson('Twilio webhook verification is not configured.', 503)
    }
    if (!(req.headers.get('content-type') || '').toLowerCase().includes('application/x-www-form-urlencoded')) {
      return errorJson('Only form-encoded Twilio webhooks are supported.', 415)
    }

    let body: Record<string, string>
    try {
      const form = await req.formData()
      body = {}
      for (const [key, value] of form.entries()) {
        if (typeof value !== 'string' || Object.hasOwn(body, key)) return errorJson('Invalid or duplicate form field', 400)
        body[key] = value
      }
    } catch { return errorJson('Invalid payload', 400) }

    const signature = req.headers.get('x-twilio-signature') || ''
    if (!verifyTwilioWebhookSignature({ publicUrl, authToken, signature, params: body })) {
      return errorJson('Invalid webhook signature', 401)
    }

    const from = String(body.from || body.From || body.msisdn || '').trim()
    const to = String(body.to || body.To || '').trim()
    const text = String(body.body || body.Body || body.text || '').trim()
    const providerMessageId = String(body.messageId || body.MessageSid || '').trim() || null
    if (!from || !text) return errorJson('Invalid SMS payload', 400)

    const res = await recordInboundSms(config, { from, to, text, providerMessageId, provider: 'twilio' })
    return json({ ok: true, optOut: res.optOut, agentHandled: res.agentHandled, duplicate: res.duplicate })
  }

  if (provider === 'httpsms') {
    const secret = process.env.HTTPSMS_WEBHOOK_SECRET || process.env.HTTPSMS_WEBHOOK_SIGNING_KEY || config.webhookSecret || ''
    if (!secret) return errorJson('httpSMS webhook secret is not configured.', 503)
    const ok = verifyHttpSmsWebhookAuth({
      secret,
      authorizationHeader: req.headers.get('authorization'),
      secretHeader: req.headers.get('x-webhook-secret') || req.headers.get('x-httpsms-secret'),
    })
    if (!ok) return errorJson('Invalid webhook signature', 401)

    const payload: any = await req.json().catch(() => null)
    if (!payload) return errorJson('Invalid JSON payload', 400)
    const eventType = String(payload.type || '')
    if (eventType && eventType !== 'message.phone.received') {
      return json({ ok: true, ignored: eventType })
    }
    const data = payload.data || payload
    const from = String(data.contact || data.from || '').trim()
    const to = String(data.owner || data.to || '').trim()
    const text = String(data.content || data.body || '').trim()
    const providerMessageId = String(data.message_id || data.id || payload.id || '').trim() || null
    if (!from || !text) return errorJson('Invalid httpSMS payload', 400)

    const res = await recordInboundSms(config, { from, to, text, providerMessageId, provider: 'httpsms' })
    return json({ ok: true, optOut: res.optOut, agentHandled: res.agentHandled, duplicate: res.duplicate })
  }

  if (provider === 'telnyx') {
    const publicKey = process.env.TELNYX_PUBLIC_KEY || config.webhookSecret || ''
    if (!publicKey) return errorJson('Telnyx public key is not configured.', 503)
    const rawBody = await req.text()
    const signatureBase64 = req.headers.get('telnyx-signature-ed25519') || ''
    const timestamp = req.headers.get('telnyx-timestamp') || ''
    if (!verifyTelnyxWebhookSignature({ publicKey, signatureBase64, timestamp, rawBody })) {
      return errorJson('Invalid Telnyx webhook signature', 401)
    }

    let parsed: any
    try { parsed = JSON.parse(rawBody) } catch { return errorJson('Invalid JSON payload', 400) }
    const eventType = String(parsed?.data?.event_type || '')
    if (eventType !== 'message.received') {
      return json({ ok: true, ignored: eventType })
    }
    const msg = parsed?.data?.payload || {}
    const from = String(msg?.from?.phone_number || '').trim()
    const to = String(msg?.to?.[0]?.phone_number || '').trim()
    const text = String(msg?.text || '').trim()
    const providerMessageId = String(msg?.id || parsed?.data?.id || '').trim() || null
    if (!from || !text) return errorJson('Invalid Telnyx SMS payload', 400)

    const res = await recordInboundSms(config, { from, to, text, providerMessageId, provider: 'telnyx' })
    return json({ ok: true, optOut: res.optOut, agentHandled: res.agentHandled, duplicate: res.duplicate })
  }

  return errorJson('Configured SMS provider does not support inbound webhooks.', 503)
}
