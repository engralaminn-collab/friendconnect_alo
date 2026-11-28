import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { grantMessageFileAccess } from '@/lib/file-access'
import { canInteract, canReadConversation, isBlockedBetween, isMessageDeletedForUser } from '@/lib/authz'

const MAX_FORWARD_TARGETS = 20

// POST /api/messages/forward  { messageId, targets: [{ receiverId? | groupId? }] }
export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = await req.json().catch(() => null)
    const messageId = String(body?.messageId || '').trim()
    const rawTargets: Array<{ receiverId?: string; groupId?: string }> = Array.isArray(body?.targets) ? body.targets : []
    if (!messageId || rawTargets.length === 0) return errorJson('messageId and targets required', 400)
    if (rawTargets.length > MAX_FORWARD_TARGETS) {
      return errorJson(`At most ${MAX_FORWARD_TARGETS} forward targets allowed`, 400)
    }

    const orig = await db.message.findUnique({ where: { id: messageId } })
    if (!orig) return errorJson('Original message not found', 404)

    const now = new Date()
    if (isMessageDeletedForUser(orig, me.id) || orig.status === 'CANCELLED') {
      return errorJson('Cannot forward this message', 403)
    }
    if (orig.expiresAt && new Date(orig.expiresAt) <= now) {
      return errorJson('Cannot forward an expired message', 403)
    }
    if (orig.scheduledFor && new Date(orig.scheduledFor) > now && orig.senderId !== me.id) {
      return errorJson('Cannot forward this message', 403)
    }

    // Source authorization: verify membership and block status
    let canAccess = false
    if (orig.conversationId) {
      const access = await canReadConversation(me.id, orig.conversationId)
      canAccess = access.allowed
    } else if (orig.groupId) {
      const mem = await db.groupMember.findUnique({
        where: { groupId_userId: { groupId: orig.groupId, userId: me.id } },
        select: { id: true },
      })
      canAccess = Boolean(mem)
    } else if (orig.senderId === me.id || orig.receiverId === me.id) {
      const otherId = orig.senderId === me.id ? orig.receiverId : orig.senderId
      canAccess = otherId ? !(await isBlockedBetween(db, me.id, otherId)) : true
    }
    if (!canAccess) return errorJson('Cannot forward this message', 403)

    const created: string[] = []
    for (const t of rawTargets) {
      if (t?.receiverId && typeof t.receiverId === 'string') {
        // Destination authorization: uses authoritative Block table + messagePermission
        if (!(await canInteract(db, me.id, t.receiverId, 'messagePermission'))) continue
        const m = await db.message.create({
          data: {
            senderId: me.id,
            receiverId: t.receiverId,
            content: orig.content,
            type: orig.type,
            fileUrl: orig.fileUrl,
            fileName: orig.fileName,
            fileSize: orig.fileSize,
            mimeType: orig.mimeType,
            status: 'SENT',
            forwardedFrom: orig.senderId,
          },
        })
        await grantMessageFileAccess(m)
        created.push(m.id)
      } else if (t?.groupId && typeof t.groupId === 'string') {
        const membership = await db.groupMember.findUnique({
          where: { groupId_userId: { groupId: t.groupId, userId: me.id } },
        })
        if (!membership) continue
        const m = await db.message.create({
          data: {
            senderId: me.id,
            groupId: t.groupId,
            content: orig.content,
            type: orig.type,
            fileUrl: orig.fileUrl,
            fileName: orig.fileName,
            fileSize: orig.fileSize,
            mimeType: orig.mimeType,
            status: 'SENT',
            forwardedFrom: orig.senderId,
          },
        })
        await grantMessageFileAccess(m)
        created.push(m.id)
      }
    }
    return json({ ok: true, forwarded: created.length, ids: created })
  } catch (error) {
    return handleRouteError(error, '/api/messages/forward')
  }
}
