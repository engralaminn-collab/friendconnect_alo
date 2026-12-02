import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { canInteract } from '@/lib/authz'
import { normalizeMessageContent } from '@/lib/socket-security.cjs'

const MAX_BROADCAST_MEMBERS = 100

// GET my broadcast lists
export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const lists = await db.broadcastList.findMany({
      where: { ownerId: me.id },
      orderBy: { createdAt: 'desc' },
      include: { members: { include: { recipient: { select: { id: true, name: true, username: true } } } } },
    })
    return json({
      lists: lists.map((l: any) => ({
        id: l.id,
        name: l.name,
        memberCount: l.members.length,
        members: l.members.map((m: any) => ({ id: m.recipient.id, name: m.recipient.name, username: m.recipient.username })),
        createdAt: l.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    return handleRouteError(error, '/api/broadcasts')
  }
}

// POST create a broadcast list (or send a broadcast)
export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') return errorJson('Invalid JSON body', 400)
    const action = String(body.action || 'create')

    if (action === 'create') {
      const name = String(body.name || '').trim().slice(0, 120)
      const rawMembers: unknown[] = Array.isArray(body.memberIds) ? body.memberIds : []
      const memberIds = Array.from(
        new Set(rawMembers.filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && v !== me.id)),
      )
      if (!name) return errorJson('name required', 400)
      if (memberIds.length === 0) return errorJson('At least one member required', 400)
      if (memberIds.length > MAX_BROADCAST_MEMBERS) {
        return errorJson(`At most ${MAX_BROADCAST_MEMBERS} members allowed`, 400)
      }
      const list = await db.broadcastList.create({ data: { ownerId: me.id, name } })
      for (const uid of memberIds) {
        const existing = await db.broadcastMember.findFirst({
          where: { broadcastListId: list.id, recipientId: uid },
          select: { id: true },
        })
        if (!existing) {
          await db.broadcastMember.create({
            data: { broadcastListId: list.id, recipientId: uid },
          })
        }
      }
      return json({ list: { id: list.id, name: list.name } })
    }

    if (action === 'send') {
      // send a broadcast message to all permitted members (creates a 1:1 message per recipient)
      const listId = String(body.listId || '').trim()
      if (!listId) return errorJson('listId required', 400)
      const normalized = normalizeMessageContent(body.content ?? '')
      if (!normalized.ok) {
        return errorJson(normalized.error, 400)
      }
      const list = await db.broadcastList.findUnique({
        where: { id: listId },
        include: { members: true },
      })
      if (!list || list.ownerId !== me.id) return errorJson('List not found', 404)
      // Membership can change after list creation (including through older
      // versions). Enforce the same cap before any messages are written.
      if (list.members.length === 0) return errorJson('At least one member required', 400)
      if (list.members.length > MAX_BROADCAST_MEMBERS) {
        return errorJson(`At most ${MAX_BROADCAST_MEMBERS} members allowed`, 400)
      }
      let sent = 0
      let denied = 0
      let failed = 0
      const failures: Array<{ recipientId: string; reason: 'not_permitted' | 'delivery_failed' }> = []
      for (const m of list.members) {
        try {
          if (!(await canInteract(db, me.id, m.recipientId, 'messagePermission'))) {
            denied++
            failures.push({ recipientId: m.recipientId, reason: 'not_permitted' })
            continue
          }
          await db.message.create({
            data: { senderId: me.id, receiverId: m.recipientId, content: normalized.content, type: 'text', status: 'SENT' },
          })
          sent++
        } catch (error) {
          // Report an incomplete batch without leaking recipient details or DB
          // errors to the caller. Do not label an outage as a permission denial.
          failed++
          failures.push({ recipientId: m.recipientId, reason: 'delivery_failed' })
          console.warn('[broadcasts] recipient delivery failed', error instanceof Error ? error.message : 'unknown error')
        }
      }
      return json({ ok: denied === 0 && failed === 0, sent, denied, failed, total: list.members.length, partial: sent > 0 && (denied > 0 || failed > 0), failures })
    }

    return errorJson('Unknown action', 400)
  } catch (error) {
    return handleRouteError(error, '/api/broadcasts')
  }
}

// DELETE a broadcast list
export async function DELETE(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const id = req.nextUrl.searchParams.get('id')
    if (!id) return errorJson('id required', 400)
    const list = await db.broadcastList.findUnique({ where: { id } })
    if (!list || list.ownerId !== me.id) return errorJson('Not found', 404)
    await db.broadcastList.delete({ where: { id } })
    return json({ ok: true })
  } catch (error) {
    return handleRouteError(error, '/api/broadcasts')
  }
}
