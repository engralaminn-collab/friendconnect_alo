import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { typedDb } from '@/lib/db-typed'
import { JARA_ID } from '@/lib/jara'

// GET /api/jara/group/consent?groupId=xxx — check consent
export async function GET(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)
  const groupId = req.nextUrl.searchParams.get('groupId')
  if (!groupId || groupId.length > 191) return errorJson('groupId required', 400)
  const membership = await typedDb.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId: me.id } },
    select: { groupId: true },
  }).catch(() => null)
  if (!membership) return errorJson('Not a member', 403)

  const consent = await typedDb.jaraGroupConsent.findUnique({ where: { groupId } }).catch(() => null)
  const jaraMember = await typedDb.groupMember.findUnique({ where: { groupId_userId: { groupId, userId: JARA_ID } } }).catch(() => null)

  return json({ consent: consent ? { ...consent, listenEnabled: false } : { groupId, enabled: false, listenEnabled: false }, isMember: !!jaraMember })
}

// POST /api/jara/group/consent — enable/disable Jara in group (admin only)
export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)

  let body: any
  try { body = await req.json() } catch { return errorJson('Invalid JSON', 400) }

  const groupId = typeof body?.groupId === 'string' ? body.groupId.trim() : ''
  if (!groupId || groupId.length > 191) return errorJson('groupId required', 400)
  if ((body.enabled !== undefined && typeof body.enabled !== 'boolean') ||
      (body.listenEnabled !== undefined && typeof body.listenEnabled !== 'boolean')) {
    return errorJson('enabled and listenEnabled must be booleans', 400)
  }
  const enabled: boolean = body.enabled ?? true
  // Group-admin consent is not individual consent from every participant.
  // Until a per-participant revocable ledger is enforced at the SFU gate,
  // never persist a misleading group-wide audio listening grant.
  if (body.listenEnabled === true) return errorJson('Group audio processing requires individual participant consent and is unavailable', 409)
  const listenEnabled = false

  const membership = await typedDb.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId: me.id } },
  }).catch(() => null)
  if (!membership) return errorJson('Not a member', 403)
  if (!['owner', 'admin', 'OWNER', 'ADMIN'].includes(membership.role)) {
    return errorJson('Only group admins can manage Jara', 403)
  }

  const consent = await typedDb.jaraGroupConsent.upsert({
    where: { groupId },
    update: {
      enabled,
      listenEnabled: enabled ? listenEnabled : false,
      consentedBy: me.id,
      consentedAt: new Date(),
    },
    create: {
      groupId,
      enabled,
      listenEnabled: enabled ? listenEnabled : false,
      consentedBy: me.id,
      consentedAt: new Date(),
    },
  })

  // Also add/remove Jara as group member
  if (enabled) {
    const exists = await typedDb.groupMember.findUnique({ where: { groupId_userId: { groupId, userId: JARA_ID } } }).catch(() => null)
    if (!exists) {
      await typedDb.groupMember.create({ data: { groupId, userId: JARA_ID, role: 'member' } })
    }
  } else {
    await typedDb.groupMember.deleteMany({ where: { groupId, userId: JARA_ID } }).catch(() => null)
  }

  await typedDb.jaraAuditLog.create({
    data: {
      action: enabled ? 'group_enable' : 'group_disable',
      actorId: me.id,
      actorRole: me.role,
      detail: `Jara ${enabled ? 'enabled' : 'disabled'} in group ${groupId} (listen=${listenEnabled})`,
      ip: req.headers.get('x-forwarded-for') || 'unknown',
    },
  }).catch(() => null)

  return json({ consent })
}
